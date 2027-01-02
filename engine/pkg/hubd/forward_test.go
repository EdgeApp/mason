package hubd

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// forwardRange is a free block of n ports for a test hub's forwards. It is
// below 32768, where neither Linux nor macOS gives outgoing connections
// their local ports: one of another test could take a port of the block.
func forwardRange(t *testing.T, n int) string {
	t.Helper()
	for base := 20000 + (os.Getpid()%50)*40; base < 32000; base += n + 7 {
		free := true
		for p := base; p < base+n && free; p++ {
			ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(p))
			if err != nil {
				free = false
				continue
			}
			_ = ln.Close()
		}
		if free {
			return fmt.Sprintf("%d-%d", base, base+n-1)
		}
	}
	t.Fatal("no free port block")
	return ""
}

// forwardEnv is a hubEnv with a forward port range of its own and a fake
// peer-process check that admits every loopback connection unless a test
// sets one.
func forwardEnv(t *testing.T, mutate ...func(*daemon.Config)) *hubEnv {
	t.Helper()
	cfg := daemon.Config{ForwardPorts: forwardRange(t, 20)}
	for _, m := range mutate {
		m(&cfg)
	}
	env := newHubEnv(t, cfg)
	env.s.fwd.reads = &fakeReads{admitAll: true}
	return env
}

// fwdCall makes a forward route request on c's hub under lease, answering
// its status, its error and its body.
func fwdCall(t *testing.T, c *daemon.Client, method, path, lease string, body any) (int, *daemon.Error, []byte) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, c.BaseURL()+path, rd)
	req.Header.Set("Authorization", "Bearer t")
	if lease != "" {
		req.Header.Set(daemon.HeaderLease, lease)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	var env daemon.Envelope
	if json.Unmarshal(data, &env) == nil && env.Error != nil {
		return res.StatusCode, &daemon.Error{ErrorBody: *env.Error}, data
	}
	return res.StatusCode, nil, data
}

// addForward creates a forward on device under lease, failing the test
// on an error.
func addForward(t *testing.T, c *daemon.Client, device, lease, label string) daemon.Forward {
	t.Helper()
	code, e, data := fwdCall(t, c, http.MethodPost, "/v1/devices/"+device+"/forwards", lease, daemon.ForwardRequest{Label: label})
	if code != http.StatusOK || e != nil {
		t.Fatalf("forward on %s: %d %v", device, code, e)
	}
	var res daemon.ForwardResult
	if err := json.Unmarshal(data, &res); err != nil || !res.OK || res.ID == "" {
		t.Fatalf("forward answer %s: %v", data, err)
	}
	return res.Forward
}

func wantCode(t *testing.T, what string, code int, e *daemon.Error, status int, want daemon.Code) {
	t.Helper()
	if code != status || e == nil || e.Code != want {
		t.Fatalf("%s: %d %v, want %d %s", what, code, e, status, want)
	}
}

// fwdListening reports whether something accepts on 127.0.0.1:port.
func fwdListening(port int) bool {
	c, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(port), time.Second)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// leaseEntryOf is lease id's entry.
func leaseEntryOf(t *testing.T, env *hubEnv, id string) *leaseEntry {
	t.Helper()
	e := env.s.leases.lookup(id)
	if e == nil {
		t.Fatalf("no lease %s", id)
	}
	return e
}

// forwardOf is lease id's forward fid.
func forwardOf(t *testing.T, env *hubEnv, lease, fid string) *forward {
	t.Helper()
	env.s.leases.mu.Lock()
	defer env.s.leases.mu.Unlock()
	f := env.s.leases.byID[lease].fwd.byID[fid]
	if f == nil {
		t.Fatalf("lease %s has no forward %s", lease, fid)
	}
	return f
}

// fakeReads is a process table and socket owner for the peer check: the
// table, and the pids whose sockets hold each peer port.
type fakeReads struct {
	mu       sync.Mutex
	admitAll bool
	table    []proc
	// holders maps a peer port to the pid holding it.
	holders map[int]int
	// reads counts the socket reads per pid; tables the table reads.
	reads  map[int]int
	tables int
	// block, when set, holds every check until it is closed; stuck does
	// too, deaf to the check's context, as the real reads are.
	block, stuck chan struct{}
	// slow is how long each table read takes, and most the most that ran
	// at once.
	slow          time.Duration
	reading, most int
	// listens are the listening sockets, by port; asked, the pids each
	// lookup of one read.
	listens map[int][]listenSocket
	asked   [][]int
}

func (f *fakeReads) listeners(ctx context.Context, pids []int, port int) ([]listenSocket, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, pids)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var out []listenSocket
	for _, l := range f.listens[port] {
		if slices.Contains(pids, l.pid) {
			out = append(out, l)
		}
	}
	return out, nil
}

func (f *fakeReads) procs(root func(name string) bool) ([]proc, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tables++
	if f.slow > 0 {
		f.reading++
		f.most = max(f.most, f.reading)
		f.mu.Unlock()
		time.Sleep(f.slow)
		f.mu.Lock()
		f.reading--
	}
	table := append([]proc(nil), f.table...)
	if f.admitAll && f.table == nil {
		// The hub env's simulator and emulator, each one process.
		table = []proc{{pid: 7, ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/Devices/SIM-UP/data"}},
			{pid: 8, ppid: 1, name: "qemu-system-aarch64", args: []string{"qemu-system-aarch64", "-avd", "Pixel_9"}}}
	}
	// As the platforms' reads do: no arguments but a possible root's.
	for i := range table {
		if !root(table[i].name) {
			table[i].args = nil
		}
	}
	return table, nil
}

func (f *fakeReads) owner() socketOwner { return f }

func (f *fakeReads) owns(ctx context.Context, pids []int, peer, local netip.AddrPort) (bool, error) {
	f.mu.Lock()
	block, stuck, all := f.block, f.stuck, f.admitAll
	f.mu.Unlock()
	if stuck != nil {
		<-stuck
	}
	if block != nil {
		select {
		case <-block:
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}
	if all {
		return true, nil
	}
	o := fdOwner{
		sockets: func(pid int) ([]int32, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.reads == nil {
				f.reads = map[int]int{}
			}
			f.reads[pid]++
			return []int32{3}, nil
		},
		tcpPorts: func(pid int, fd int32) (int, int, bool) {
			f.mu.Lock()
			defer f.mu.Unlock()
			for port, holder := range f.holders {
				if holder == pid {
					return port, int(local.Port()), true
				}
			}
			return 0, 0, false
		},
	}
	return o.owns(ctx, pids, peer, local)
}

func (f *fakeReads) set(table []proc, holders map[int]int) {
	f.mu.Lock()
	f.table, f.holders, f.admitAll = table, holders, false
	f.mu.Unlock()
}

// U1: portForward and its reason, by device kind; the operator's
// capabilities JSON passes through as written.
func TestForward_Capability(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	env.mu.Lock()
	env.emuAVD, env.tv = "Pixel_9", true
	env.mu.Unlock()
	want := map[string]string{"PIXEL-1": "", "IPHONE-1": "", "SIM-UP": "", "emulator-5554": "", "TV-1": "TV", "mock-1": "no known address"}
	for id, reason := range want {
		d := env.device(id)
		if d.PortForward != (reason == "") || d.PortForwardReason != reason {
			t.Errorf("%s: portForward %v %q, want reason %q", id, d.PortForward, d.PortForwardReason, reason)
		}
	}
	for _, c := range []struct {
		d      daemon.DeviceInfo
		reason string
	}{
		{daemon.DeviceInfo{ID: "arn:x", Platform: "android", Kind: "device", Provider: "devicefarm"}, "cloud device"},
		{daemon.DeviceInfo{ID: daemon.ComputerID, Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind}, "computer device"},
		{daemon.DeviceInfo{ID: "browser-generic-1", Platform: "web", Kind: daemon.BrowserKind}, ""},
		{daemon.DeviceInfo{ID: "x", Platform: "android", Kind: "device", Address: &daemon.DeviceAddress{IPv4: "fe80::1"}}, "no known address"},
	} {
		if ok, why := env.s.forwardable(c.d); ok != (c.reason == "") || why != c.reason {
			t.Errorf("%s: %v %q, want %q", c.d.ID, ok, why, c.reason)
		}
	}
	// An iPhone without an address (no engine.wda, or WebDriverAgent gave
	// none) cannot forward.
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP(""), nil
	})
	if code, e, _ := postPrepare(t, env.front("admin", permsManage), "IPHONE-1"); code != http.StatusOK || e != nil {
		t.Fatalf("prepare: %d %v", code, e)
	}
	env.settled()
	if d := env.device("IPHONE-1"); d.PortForward || d.PortForwardReason != "no known address" {
		t.Errorf("an iPhone without an address: %v %q", d.PortForward, d.PortForwardReason)
	}
	// The operator's capabilities stay as written; portForward is never
	// read from them.
	env.rewrite(`{"hubDevices": [{"id": "SIM-UP", "capabilities": {"portForward": false, "camera": true}}, {"id": "mock-1", "capabilities": {"portForward": true}}]}`)
	sim, mock := env.device("SIM-UP"), env.device("mock-1")
	compact := func(raw json.RawMessage) string {
		var b bytes.Buffer
		_ = json.Compact(&b, raw)
		return b.String()
	}
	if !sim.PortForward || compact(sim.Capabilities) != `{"portForward":false,"camera":true}` || mock.PortForward || compact(mock.Capabilities) != `{"portForward":true}` {
		t.Fatalf("capabilities: %v %s / %v %s", sim.PortForward, sim.Capabilities, mock.PortForward, mock.Capabilities)
	}
}

// U2 (owner side): a selector with require portForward skips devices
// that cannot forward; a named one is refused CAPABILITY_UNAVAILABLE;
// cloud is refused; an unknown requirement is USAGE; a lease without the
// requirement is unchanged; require survives the journal and a restore.
func TestForward_LeaseRequire(t *testing.T) {
	env := forwardEnv(t)
	env.mu.Lock()
	env.tv = true
	env.mu.Unlock()
	ctx := t.Context()
	fwd := []string{daemon.RequirePortForward}
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1", Require: fwd})
	if de := wantErrCode(t, err, daemon.CodeCapabilityUnavailable); !strings.Contains(de.Message, "mock-1 cannot forward ports: no known address") {
		t.Fatalf("named: %v", de)
	}
	_, err = env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "TV-1", Require: fwd})
	wantErrCode(t, err, daemon.CodeCapabilityUnavailable)
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"}, Require: fwd})
	if de := wantErrCode(t, err, daemon.CodeDeviceNotFound); !strings.Contains(de.Message, "can forward ports") {
		t.Fatalf("selector: %v", de)
	}
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Location: daemon.LocationCloud, Platform: "android"}, Require: fwd})
	wantErrCode(t, err, daemon.CodeCapabilityUnavailable)
	_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{"teleport"}})
	wantErrCode(t, err, daemon.CodeUsage)
	// A selector that matches a simulator and mocks gets the simulator.
	sim := env.lease(env.remote, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios"}, Require: fwd, TTLSec: 600})
	if sim.Lease.Device != "SIM-UP" || sim.Device == nil || !sim.Device.PortForward {
		t.Fatalf("selector lease %+v %+v", sim.Lease, sim.Device)
	}
	// Without the requirement nothing changes: an incapable device leases.
	plain := env.lease(env.remote, daemon.LeaseRequest{Device: "mock-1", TTLSec: 600})
	state := stateOnDisk(t, env.s.Server)
	got := map[string][]string{}
	for _, r := range state.Leases {
		got[r.ID] = r.Require
	}
	if len(got[sim.Lease.ID]) != 1 || got[sim.Lease.ID][0] != daemon.RequirePortForward || got[plain.Lease.ID] != nil {
		t.Fatalf("journal require %v", got)
	}
	// Restored after a restart, the lease keeps it, and forwards work on it.
	env.s.Server.Server.Shutdown("signal TERM")
	<-env.s.Done()
	env2 := forwardEnv(t)
	loadRestartState(t, env2, state)
	e := leaseEntryOf(t, env2, sim.Lease.ID)
	env2.s.leases.mu.Lock()
	req := e.require
	env2.s.leases.mu.Unlock()
	if !daemon.Requires(req, daemon.RequirePortForward) {
		t.Fatalf("restored require %v", req)
	}
	addForward(t, env2.remote, "SIM-UP", sim.Lease.ID, "after restart")
	if code, e, _ := fwdCall(t, env2.remote, http.MethodPost, "/v1/devices/mock-1/forwards", plain.Lease.ID, nil); code != http.StatusNotImplemented || e.Code != daemon.CodeCapabilityUnavailable {
		t.Fatalf("restored plain lease: %d %v", code, e)
	}
}

// U3: ports come from the range, unique, skipping one something holds,
// freed on close, NO_FORWARD_PORT when none is left; six forwards per
// lease with distinct ports, a seventh FORWARD_LIMIT, a delete frees its
// slot, and a second lease gets its own six.
func TestForward_PortsAndLimit(t *testing.T) {
	env := forwardEnv(t, func(c *daemon.Config) { c.ForwardPorts = forwardRange(t, 13) })
	env.mu.Lock()
	env.emuAVD = "Pixel_9"
	env.mu.Unlock()
	lo, hi, _ := daemon.ParsePortRange(env.s.cfg.ForwardPorts)
	// Something else holds the range's first port.
	held, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(lo))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	ports := map[int]bool{}
	var fs []daemon.Forward
	for i := range maxForwardsPerLease {
		f := addForward(t, env.remote, "SIM-UP", sim.Lease.ID, "svc"+strconv.Itoa(i))
		if f.DevicePort < lo || f.DevicePort > hi || f.DevicePort == lo || ports[f.DevicePort] || f.DeviceHost != "127.0.0.1" || f.Label != "svc"+strconv.Itoa(i) {
			t.Fatalf("forward %d: %+v (range %d-%d)", i, f, lo, hi)
		}
		ports[f.DevicePort] = true
		fs = append(fs, f)
	}
	code, e, _ := fwdCall(t, env.remote, http.MethodPost, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	wantCode(t, "a seventh", code, e, http.StatusConflict, daemon.CodeForwardLimit)
	if !strings.Contains(e.Message, "SIM-UP already has 6 forwards on this lease") {
		t.Fatalf("limit sentence %q", e.Message)
	}
	code, _, data := fwdCall(t, env.remote, http.MethodGet, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	var list daemon.ForwardsResult
	if code != http.StatusOK || json.Unmarshal(data, &list) != nil || len(list.Forwards) != 6 {
		t.Fatalf("list %d %s", code, data)
	}
	code, e, data = fwdCall(t, env.remote, http.MethodDelete, "/v1/devices/SIM-UP/forwards/"+fs[2].ID, sim.Lease.ID, nil)
	if code != http.StatusOK || e != nil || !strings.Contains(string(data), fs[2].ID) {
		t.Fatalf("delete %d %v %s", code, e, data)
	}
	if fwdListening(fs[2].DevicePort) {
		t.Fatal("a deleted forward still listens")
	}
	delete(ports, fs[2].DevicePort)
	if !fwdListening(fs[3].DevicePort) {
		t.Fatal("deleting one closed another")
	}
	again := addForward(t, env.remote, "SIM-UP", sim.Lease.ID, "again")
	ports[again.DevicePort] = true
	code, e, _ = fwdCall(t, env.remote, http.MethodDelete, "/v1/devices/SIM-UP/forwards/"+fs[2].ID, sim.Lease.ID, nil)
	wantCode(t, "a second delete", code, e, http.StatusNotFound, daemon.CodeDeviceNotFound)
	// A second lease on the node gets its own six; then the range (13
	// ports, one held) has none left.
	emu := env.lease(env.remote, daemon.LeaseRequest{Device: "emulator-5554", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	for i := range maxForwardsPerLease {
		f := addForward(t, env.remote, "emulator-5554", emu.Lease.ID, "")
		if ports[f.DevicePort] || f.DeviceHost != emulatorHostAlias {
			t.Fatalf("emulator forward %d: %+v", i, f)
		}
		ports[f.DevicePort] = true
	}
	_ = again
	if _, _, pe := env.s.fwd.ports.take("127.0.0.1"); pe == nil || pe.Code != daemon.CodeNoForwardPort {
		t.Fatalf("an exhausted range: %v", pe)
	}
	// A release frees the lease's ports.
	if _, err := env.remote.ReleaseLease(t.Context(), emu.Lease.ID); err != nil {
		t.Fatal(err)
	}
	ln, port, pe := env.s.fwd.ports.take("127.0.0.1")
	if pe != nil {
		t.Fatalf("after a release: %v", pe)
	}
	_ = ln.Close()
	env.s.fwd.ports.free(port)
}

// Creations that run at once share the limit: of twelve on one lease six
// are granted.
func TestForward_LimitAtOnce(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	e := leaseEntryOf(t, env, sim.Lease.ID)
	const calls = 2 * maxForwardsPerLease
	// No listener opens until every creation has its slot or its refusal.
	open := make(chan struct{})
	env.s.fwd.ports.listen = func(addr string) (net.Listener, error) {
		<-open
		return net.Listen("tcp", addr)
	}
	var granted, limited atomic.Int32
	var wg sync.WaitGroup
	for range calls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := httptest.NewRequest(http.MethodPost, "/v1/devices/SIM-UP/forwards", nil)
			r.SetPathValue("id", "SIM-UP")
			w := httptest.NewRecorder()
			env.s.handleCreateForward(w, r, e)
			switch {
			case w.Code == http.StatusOK:
				granted.Add(1)
			case w.Code == http.StatusConflict && strings.Contains(w.Body.String(), string(daemon.CodeForwardLimit)):
				limited.Add(1)
			default:
				t.Errorf("answered %d %s", w.Code, w.Body)
			}
		}()
	}
	waitFor(t, func() bool {
		env.s.leases.mu.Lock()
		defer env.s.leases.mu.Unlock()
		return e.fwd.creating+int(limited.Load()) == calls
	})
	close(open)
	wg.Wait()
	env.s.fwd.ports.mu.Lock()
	used := len(env.s.fwd.ports.used)
	env.s.fwd.ports.mu.Unlock()
	if granted.Load() != maxForwardsPerLease || limited.Load() != calls-maxForwardsPerLease || used != maxForwardsPerLease {
		t.Fatalf("%d granted, %d refused, %d ports used", granted.Load(), limited.Load(), used)
	}
}

func TestForward_PortRangeSource(t *testing.T) {
	s := &Server{}
	t.Setenv(daemon.EnvForwardPorts, "45000-45009")
	s.initForwards()
	if s.fwd.ports.lo != 45000 || s.fwd.ports.hi != 45009 {
		t.Fatalf("MASON_FORWARD_PORTS: %d-%d", s.fwd.ports.lo, s.fwd.ports.hi)
	}
	s.cfg.ForwardPorts = "46000-46001"
	s.initForwards()
	if s.fwd.ports.lo != 46000 || s.fwd.ports.hi != 46001 {
		t.Fatalf("--forward-ports over the environment: %d-%d", s.fwd.ports.lo, s.fwd.ports.hi)
	}
	s.cfg.ForwardPorts = "bad"
	s.initForwards()
	t.Setenv(daemon.EnvForwardPorts, "")
	s.cfg.ForwardPorts = ""
	s.initForwards()
	if s.fwd.ports.lo != 41000 || s.fwd.ports.hi != 41999 {
		t.Fatalf("default: %d-%d", s.fwd.ports.lo, s.fwd.ports.hi)
	}
	for _, bad := range []string{"", "1-2", "41000", "x-y", "42000-41000", "1000-70000"} {
		if _, _, e := daemon.ParsePortRange(bad); e == nil || e.Code != daemon.CodeUsage {
			t.Errorf("%q: %v", bad, e)
		}
	}
	// A candidate that will not bind is skipped, without being marked.
	p := newPortPool(1, 3)
	p.listen = func(addr string) (net.Listener, error) {
		if strings.HasSuffix(addr, ":1") {
			return nil, errors.New("in use")
		}
		return net.Listen("tcp", "127.0.0.1:0")
	}
	ln, port, e := p.take("127.0.0.1")
	if e != nil || port != 2 || p.used[1] {
		t.Fatalf("skip: %d %v %v", port, e, p.used)
	}
	_ = ln.Close()
}

// A port whose service listens on every address is skipped, though macOS
// would bind the forward's own address beside it.
func TestForward_PortAnswering(t *testing.T) {
	svc, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	taken := svc.Addr().(*net.TCPAddr).Port
	p := newPortPool(taken, taken+1)
	p.listen = func(string) (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }
	// The other port may be some other process's: only svc's is asked.
	p.answers = func(addr string) bool { return addr == svc.Addr().String() && portAnswers(addr) }
	ln, port, e := p.take("127.0.0.1")
	if e != nil || port != taken+1 {
		t.Fatalf("took %d, where %d answers: %v", port, taken, e)
	}
	_ = ln.Close()
}

// U6: the forward routes refuse a lease granted without portForward,
// another holder's lease and a missing lease header.
func TestForward_RouteRefusals(t *testing.T) {
	env := forwardEnv(t, func(c *daemon.Config) { c.PrincipalKey, c.VerifyPrincipal = []byte("k"), testPrincipal })
	alice, bob := env.front("account:alice", permsUse), env.front("account:bob", permsUse)
	plain := env.lease(alice, daemon.LeaseRequest{Device: "mock-1", TTLSec: 600})
	for _, m := range []string{http.MethodPost, http.MethodGet} {
		code, e, _ := fwdCall(t, alice, m, "/v1/devices/mock-1/forwards", plain.Lease.ID, nil)
		wantCode(t, m+" without portForward", code, e, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	}
	code, e, _ := fwdCall(t, alice, http.MethodDelete, "/v1/devices/mock-1/forwards/x", plain.Lease.ID, nil)
	wantCode(t, "delete without portForward", code, e, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	sim := env.lease(alice, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	code, e, _ = fwdCall(t, bob, http.MethodPost, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	wantCode(t, "another holder's lease", code, e, http.StatusForbidden, daemon.CodeForbidden)
	code, e, _ = fwdCall(t, bob, http.MethodGet, "/v1/devices/SIM-UP/forwards", "", nil)
	wantCode(t, "no lease header", code, e, http.StatusConflict, daemon.CodeLeaseRequired)
	code, e, _ = fwdCall(t, alice, http.MethodGet, "/v1/devices/SIM-UP/forwards", plain.Lease.ID, nil)
	wantCode(t, "another device's lease", code, e, http.StatusConflict, daemon.CodeLeaseRequired)
	code, e, _ = fwdCall(t, alice, http.MethodPost, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, "not an object")
	wantCode(t, "a bad body", code, e, http.StatusBadRequest, daemon.CodeUsage)
	f := addForward(t, alice, "SIM-UP", sim.Lease.ID, strings.Repeat("l", 80))
	if len(f.Label) != 64 {
		t.Fatalf("label %d", len(f.Label))
	}
	code, e, _ = fwdCall(t, alice, http.MethodPost, "/v1/devices/SIM-UP/forwards/nope/connect", sim.Lease.ID, nil)
	wantCode(t, "connect to no forward", code, e, http.StatusNotFound, daemon.CodeDeviceNotFound)
	code, e, _ = fwdCall(t, alice, http.MethodGet, "/v1/devices/NOPE/forwards", sim.Lease.ID, nil)
	wantCode(t, "an unknown device", code, e, http.StatusNotFound, daemon.CodeDeviceNotFound)
}

// broker is the broker's end of a forward's stream, for tests: it accepts
// the inner streams and echoes each connection, prefixed.
type broker struct {
	conn   net.Conn
	ended  chan string
	stop   chan struct{}
	served atomic.Int32
}

// attachBroker attaches an echoing broker to f.
func attachBroker(t *testing.T, f *forward) *broker {
	t.Helper()
	a, b := net.Pipe()
	if _, err := f.attach(a); err != nil {
		t.Fatal(err)
	}
	br := &broker{conn: b, ended: make(chan string, 1), stop: make(chan struct{})}
	sess, err := wire.InnerServer(b)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			st, ended, err := wire.AcceptStream(sess)
			if err != nil {
				return
			}
			if ended != "" {
				br.ended <- ended
				return
			}
			br.served.Add(1)
			go func() {
				defer st.Close()
				_ = wire.Accept(st)
				buf := make([]byte, 64)
				n, _ := st.Read(buf)
				_, _ = st.Write(append([]byte("echo:"), buf[:n]...))
			}()
		}
	}()
	t.Cleanup(func() { _ = sess.Close() })
	return br
}

// stalledBroker attaches a link nobody reads: a broker whose yamux window
// is full.
func stalledBroker(t *testing.T, f *forward) net.Conn {
	t.Helper()
	a, b := net.Pipe()
	if _, err := f.attach(a); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Close() })
	return b
}

// roundTrip connects to 127.0.0.1:port as the device would, sends msg,
// half-closes and reads the whole answer.
func roundTrip(port int, msg string) (string, error) {
	c, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(port), time.Second)
	if err != nil {
		return "", err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(20 * time.Second))
	errc := make(chan error, 1)
	go func() {
		_, err := io.WriteString(c, msg)
		if err == nil {
			err = c.(*net.TCPConn).CloseWrite()
		}
		errc <- err
	}()
	got, err := io.ReadAll(c)
	if werr := <-errc; werr != nil {
		return string(got), werr
	}
	return string(got), err
}

// A connection through an attached link reaches the broker and back; with
// no broker attached it is closed at once.
func TestForward_CarriesConnections(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	fw := addForward(t, env.remote, "SIM-UP", sim.Lease.ID, "metro")
	if got, _ := roundTrip(fw.DevicePort, "hi"); got != "" {
		t.Fatalf("detached: %q", got)
	}
	f := forwardOf(t, env, sim.Lease.ID, fw.ID)
	br := attachBroker(t, f)
	if got, err := roundTrip(fw.DevicePort, "hello"); got != "echo:hello" {
		t.Fatalf("attached: %q %v", got, err)
	}
	_, _, data := fwdCall(t, env.remote, http.MethodGet, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	if !strings.Contains(string(data), `"attached": true`) {
		t.Fatalf("list %s", data)
	}
	// A second attach (the broker reconnected) replaces the first.
	br2 := attachBroker(t, f)
	if got, _ := roundTrip(fw.DevicePort, "again"); got != "echo:again" || br2.served.Load() != 1 {
		t.Fatalf("reattached: %q", got)
	}
	_ = br
	if _, err := env.remote.ReleaseLease(t.Context(), sim.Lease.ID); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-br2.ended:
		if r != wire.EndedLease {
			t.Fatalf("ended %q", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no ended frame")
	}
	if _, err := f.attach(&nopStream{}); err == nil {
		t.Fatal("attached to a closed forward")
	}
}

type nopStream struct{}

func (*nopStream) Read([]byte) (int, error)    { return 0, io.EOF }
func (*nopStream) Write(p []byte) (int, error) { return len(p), nil }
func (*nopStream) Close() error                { return nil }

// fakeConn is a connection with the given addresses.
type fakeConn struct {
	net.Conn
	remote, local net.Addr
}

func (c fakeConn) RemoteAddr() net.Addr { return c.remote }
func (c fakeConn) LocalAddr() net.Addr  { return c.local }

// U4: who a forward admits.
func TestForward_Admits(t *testing.T) {
	tcp := func(s string) net.Addr { a, _ := net.ResolveTCPAddr("tcp", s); return a }
	phone := &forward{s: &Server{}, kind: fwdPhysical, source: net.ParseIP("192.168.101.23")}
	ctx := t.Context()
	if !phone.admit(ctx, fakeConn{remote: tcp("192.168.101.23:5000"), local: tcp("192.168.101.1:41000")}) {
		t.Fatal("the phone's own address was refused")
	}
	for _, from := range []string{"192.168.101.24:5000", "127.0.0.1:5000", "[::1]:5000"} {
		if phone.admit(ctx, fakeConn{remote: tcp(from), local: tcp("192.168.101.1:41000")}) {
			t.Errorf("%s admitted to a phone's forward", from)
		}
	}
	if (&forward{s: &Server{}, kind: fwdPhysical}).admit(ctx, fakeConn{remote: tcp("192.168.101.23:5000"), local: tcp("192.168.101.1:41000")}) {
		t.Error("a phone forward with no address admitted a connection")
	}
	// A loopback forward on a node of 2,000 processes, 5 of them the
	// simulator's: one check reads only those 5 pids' sockets.
	var table []proc
	for pid := 2; pid < 2002; pid++ {
		table = append(table, proc{pid: pid, ppid: 1, name: "other", args: []string{"/usr/bin/other"}})
	}
	table = append(table,
		proc{pid: 4000, ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/CoreSimulator/Devices/SIM-UP/data/var/run/launchd_bootstrap.plist"}},
		proc{pid: 4001, ppid: 4000, name: "SpringBoard"}, proc{pid: 4002, ppid: 4000, name: "Safari"},
		proc{pid: 4003, ppid: 4002, name: "WebContent"}, proc{pid: 4004, ppid: 4001, name: "app"},
		proc{pid: 5000, ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/Devices/SIM-OTHER/data"}})
	reads := &fakeReads{}
	reads.set(table, map[int]int{50001: 4003, 50002: 1500, 50003: 5000})
	f := &forward{kind: fwdSimulator, port: 41000, peers: newPeerSet(reads, peerTarget{kind: fwdSimulator, udid: "SIM-UP"})}
	if got := f.peers.current(); len(got) != 5 {
		t.Fatalf("pid set %v", got)
	}
	start := time.Now()
	if !f.admit(ctx, fakeConn{remote: tcp("127.0.0.1:50001"), local: tcp("127.0.0.1:41000")}) {
		t.Fatal("the simulator's own process was refused")
	}
	if took := time.Since(start); took > 50*time.Millisecond {
		t.Fatalf("one check took %v", took)
	}
	reads.mu.Lock()
	for pid := range reads.reads {
		if pid < 4000 || pid > 4004 {
			t.Errorf("the check read pid %d's sockets", pid)
		}
	}
	reads.reads = nil
	tablesBefore := reads.tables
	reads.mu.Unlock()
	// Another process, another simulator's, and a peer that is not
	// loopback are refused; a miss resolves the set once more.
	for _, from := range []string{"127.0.0.1:50002", "127.0.0.1:50003", "127.0.0.1:50009", "10.0.0.2:50001"} {
		if f.admit(ctx, fakeConn{remote: tcp(from), local: tcp("127.0.0.1:41000")}) {
			t.Errorf("%s admitted", from)
		}
	}
	reads.mu.Lock()
	if reads.tables != tablesBefore+3 {
		t.Errorf("each loopback miss refreshes once: %d table reads, want %d", reads.tables-tablesBefore, 3)
	}
	reads.mu.Unlock()
	// A process the simulator started after the forward is found by the
	// refresh.
	reads.set(append(table, proc{pid: 4100, ppid: 4001, name: "late"}), map[int]int{50001: 4003, 50005: 4100})
	if !f.admit(ctx, fakeConn{remote: tcp("127.0.0.1:50005"), local: tcp("127.0.0.1:41000")}) {
		t.Fatal("a process started after the forward was refused")
	}
	// No pid set at all: refused.
	empty := &forward{kind: fwdBrowser, port: 41000, peers: newPeerSet(reads, peerTarget{kind: fwdBrowser, profile: "/nowhere"})}
	if empty.admit(ctx, fakeConn{remote: tcp("127.0.0.1:50001"), local: tcp("127.0.0.1:41000")}) {
		t.Fatal("a connection with no identifiable owner was admitted")
	}
	if (&forward{kind: fwdSimulator}).admit(ctx, fakeConn{remote: tcp("127.0.0.1:50001"), local: tcp("127.0.0.1:41000")}) {
		t.Fatal("a forward without a pid set admitted")
	}
}

// Connections that miss the pid set at once share one table read at a
// time, and one that a later read already covers makes none: a burst is
// answered in about two reads, not one each.
func TestForward_MissesShareARefresh(t *testing.T) {
	reads := &fakeReads{slow: 30 * time.Millisecond}
	table := []proc{{pid: 7, ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/Devices/SIM-UP/data"}}, {pid: 8, ppid: 7, name: "app"}}
	reads.set(table[:1], map[int]int{50001: 8})
	ps := newPeerSet(reads, peerTarget{kind: fwdSimulator, udid: "SIM-UP"})
	// The app starts, and opens many connections at once.
	reads.set(table, map[int]int{50001: 8})
	peer, local := netip.MustParseAddrPort("127.0.0.1:50001"), netip.MustParseAddrPort("127.0.0.1:41000")
	var wg sync.WaitGroup
	var refused atomic.Int32
	ctx, cancel := context.WithTimeout(t.Context(), forwardCheckDeadline)
	defer cancel()
	for range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if ok, _ := ps.admits(ctx, peer, local); !ok {
				refused.Add(1)
			}
		}()
	}
	wg.Wait()
	if refused.Load() != 0 {
		t.Errorf("%d of the device's connections were refused", refused.Load())
	}
	reads.mu.Lock()
	defer reads.mu.Unlock()
	if reads.most != 1 || reads.tables > 4 {
		t.Errorf("%d table reads, %d at once", reads.tables, reads.most)
	}
	if t2 := (peerTarget{kind: fwdEmulator}); t2.mayBeRoot("zsh") || !t2.mayBeRoot("qemu-system-aarc") || !(peerTarget{kind: fwdBrowser}).mayBeRoot("any") || (peerTarget{kind: fwdSimulator}).mayBeRoot("zsh") || !(peerTarget{kind: fwdSimulator}).mayBeRoot("launchd_sim") {
		t.Error("mayBeRoot")
	}
}

// U4: the check runs off the accept loop under its deadline: a blocked
// check never delays the next accept, and one past the deadline closes
// its connection.
func TestForward_CheckDeadline(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	fw := addForward(t, env.remote, "SIM-UP", sim.Lease.ID, "")
	f := forwardOf(t, env, sim.Lease.ID, fw.ID)
	attachBroker(t, f)
	reads := env.s.fwd.reads.(*fakeReads)
	block := make(chan struct{})
	reads.mu.Lock()
	reads.block = block
	reads.mu.Unlock()
	start := time.Now()
	slow, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(fw.DevicePort))
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Close()
	// While that check is blocked the loop accepts the next connection.
	next, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(fw.DevicePort), time.Second)
	if err != nil {
		t.Fatalf("the next accept waited: %v", err)
	}
	_ = next.Close()
	_ = slow.SetReadDeadline(time.Now().Add(5 * time.Second))
	if n, err := slow.Read(make([]byte, 1)); n != 0 || err == nil {
		t.Fatalf("the blocked check's connection: %d %v", n, err)
	}
	if took := time.Since(start); took < forwardCheckDeadline || took > 2*time.Second {
		t.Fatalf("closed after %v, want the %v deadline", took, forwardCheckDeadline)
	}
	close(block)
	// A check that hears no deadline (a process read in the kernel) is
	// left behind: the connection closes at the deadline all the same.
	stuck := make(chan struct{})
	reads.mu.Lock()
	reads.block, reads.stuck = nil, stuck
	reads.mu.Unlock()
	start = time.Now()
	deaf, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(fw.DevicePort))
	if err != nil {
		t.Fatal(err)
	}
	defer deaf.Close()
	_ = deaf.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := deaf.Read(make([]byte, 1))
	took := time.Since(start)
	close(stuck)
	if n != 0 || err == nil || errors.Is(err, os.ErrDeadlineExceeded) || took < forwardCheckDeadline {
		t.Fatalf("the stuck check's connection: %d %v after %v", n, err, took)
	}
	reads.mu.Lock()
	reads.stuck = nil
	reads.mu.Unlock()
	if got, _ := roundTrip(fw.DevicePort, "ok"); got != "echo:ok" {
		t.Fatalf("after the block: %q", got)
	}
}

// U4 on Linux's reads: one SOCK_DIAG lookup by the 4-tuple, then the fds
// of the device's 5 pids only, on a node of 2,000 processes and 20,000
// sockets; no read of /proc/net/tcp*.
func TestForward_DiagOwner(t *testing.T) {
	var lookups atomic.Int32
	var mu sync.Mutex
	fdReads := map[int]int{}
	inodes := map[netip.AddrPort]uint32{}
	links := map[int][]string{}
	ino := uint32(100000)
	for pid := 2; pid < 2002; pid++ {
		for range 10 {
			ino++
			links[pid] = append(links[pid], "socket:["+strconv.Itoa(int(ino))+"]")
		}
	}
	device := []int{4000, 4001, 4002, 4003, 4004}
	for _, pid := range device {
		links[pid] = []string{"/dev/null", "pipe:[1]"}
	}
	peer := netip.MustParseAddrPort("127.0.0.1:50001")
	local := netip.MustParseAddrPort("127.0.0.1:41000")
	inodes[peer] = 999999
	links[4003] = append(links[4003], "socket:[999999]")
	o := diagOwner{
		inode: func(src, dst netip.AddrPort) (uint32, error) {
			lookups.Add(1)
			if dst != local {
				return 0, errNoSocket
			}
			if i, ok := inodes[src]; ok {
				return i, nil
			}
			return 0, errNoSocket
		},
		fdLinks: func(pid int) ([]string, error) {
			mu.Lock()
			fdReads[pid]++
			mu.Unlock()
			if l, ok := links[pid]; ok {
				return l, nil
			}
			return nil, os.ErrNotExist
		},
	}
	start := time.Now()
	ok, err := o.owns(t.Context(), device, peer, local)
	if !ok || err != nil || lookups.Load() != 1 || time.Since(start) > 50*time.Millisecond {
		t.Fatalf("owns %v %v, %d lookups, %v", ok, err, lookups.Load(), time.Since(start))
	}
	for pid := range fdReads {
		if pid < 4000 || pid > 4004 {
			t.Errorf("read the fds of pid %d", pid)
		}
	}
	if ok, err := o.owns(t.Context(), device, netip.MustParseAddrPort("127.0.0.1:50002"), local); ok || !errors.Is(err, errNoSocket) {
		t.Fatalf("an unknown socket: %v %v", ok, err)
	}
	inodes[netip.MustParseAddrPort("127.0.0.1:50003")] = 100001 // pid 2's
	if ok, _ := o.owns(t.Context(), device, netip.MustParseAddrPort("127.0.0.1:50003"), local); ok {
		t.Fatal("another process's socket was taken for the device's")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if ok, _ := o.owns(ctx, []int{9}, peer, local); ok {
		t.Fatal("a cancelled check admitted")
	}
	if ok, _ := (fdOwner{sockets: func(int) ([]int32, error) { return []int32{1}, nil }, tcpPorts: func(int, int32) (int, int, bool) { return 0, 0, false }}).owns(ctx, []int{9}, peer, local); ok {
		t.Fatal("a cancelled fd check admitted")
	}
	if ok, _ := (fdOwner{sockets: func(int) ([]int32, error) { return nil, os.ErrNotExist }}).owns(t.Context(), []int{9}, peer, local); ok {
		t.Fatal("a gone process admitted")
	}
}

// The SOCK_DIAG request carries the exact 4-tuple, and its answer's inode
// is read; an error answer is no socket.
func TestForward_DiagWire(t *testing.T) {
	src, dst := netip.MustParseAddrPort("127.0.0.1:50001"), netip.MustParseAddrPort("127.0.0.1:41000")
	req := diagRequest(7, src, dst)
	if len(req) != 72 || req[16] != afInet || req[17] != ipprotoTCP || req[24] != 0xc3 || req[25] != 0x51 || req[26] != 0xa0 || req[27] != 0x28 ||
		!bytes.Equal(req[28:32], []byte{127, 0, 0, 1}) || !bytes.Equal(req[44:48], []byte{127, 0, 0, 1}) {
		t.Fatalf("request % x", req)
	}
	if r6 := diagRequest(1, netip.MustParseAddrPort("[::1]:1"), netip.MustParseAddrPort("[::1]:2")); r6[16] != afInet6 || r6[43] != 1 {
		t.Fatalf("v6 request % x", r6)
	}
	msg := func(seq uint32, typ uint16, body []byte) []byte {
		b := make([]byte, nlmsgHdrLen+len(body))
		putU32(b[0:], uint32(len(b)))
		putU16(b[4:], typ)
		putU32(b[8:], seq)
		copy(b[nlmsgHdrLen:], body)
		return b
	}
	body := make([]byte, 72)
	putU32(body[inetDiagMsgInode:], 4242)
	if ino, err := diagInode(append(msg(6, sockDiagByFamily, make([]byte, 72)), msg(7, sockDiagByFamily, body)...), 7); err != nil || ino != 4242 {
		t.Fatalf("inode %d %v", ino, err)
	}
	errBody := make([]byte, 4)
	putU32(errBody, uint32(0xfffffffe)) // -ENOENT
	if _, err := diagInode(msg(7, nlmsgError, errBody), 7); !errors.Is(err, errNoSocket) {
		t.Fatalf("error answer %v", err)
	}
	if _, err := diagInode(msg(7, sockDiagByFamily, []byte{1}), 7); err == nil {
		t.Fatal("a short answer was read")
	}
	if _, err := diagInode([]byte{200, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0}, 7); err == nil {
		t.Fatal("a cut answer was read")
	}
	if _, err := diagInode(nil, 7); !errors.Is(err, errNoSocket) {
		t.Fatal("nothing")
	}
	for stat, want := range map[string]string{"12 (a b) S 34 1": "a b/34", "12 ((x)) R 7 1": "(x)/7", "bad": "/0", "1 (x)": "/0"} {
		name, ppid, _ := parseProcStat(stat)
		if got := name + "/" + strconv.Itoa(ppid); got != want && !(want == "/0" && ppid == 0) {
			t.Errorf("%q: %q", stat, got)
		}
	}
	if got := splitArgs([]byte("a\x00b c\x00\x00")); len(got) != 2 || got[1] != "b c" || splitArgs(nil) != nil {
		t.Fatalf("splitArgs %q", got)
	}
}

func putU32(b []byte, v uint32) { binary.NativeEndian.PutUint32(b, v) }
func putU16(b []byte, v uint16) { binary.NativeEndian.PutUint16(b, v) }

// The root processes of each kind of device.
func TestForward_PeerRoots(t *testing.T) {
	table := []proc{
		{pid: 10, ppid: 1, name: "qemu-system-aarch64", args: []string{"/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64", "-avd", "Pixel_9", "-port", "5554"}},
		{pid: 11, ppid: 1, name: "qemu-system-aarch64", args: []string{"qemu-system-aarch64", "@Other"}},
		{pid: 12, ppid: 1, name: "emulator", args: []string{"emulator", "-avd", "Pixel_9"}},
		{pid: 13, ppid: 1, name: "qemu-system-aarch64", args: []string{"qemu-system-aarch64", "-avd", "Third", "-port", "5556"}},
		{pid: 20, ppid: 1, name: "Google Chrome", args: []string{"/Chrome", "--user-data-dir=/p/lease-1", "--headless"}},
		{pid: 21, ppid: 20, name: "Google Chrome He", args: []string{"/Chrome Helper", "--type=renderer"}},
		{pid: 22, ppid: 1, name: "Google Chrome", args: []string{"/Chrome", "--user-data-dir=/p/lease-2"}},
		{pid: 23, ppid: 23, name: "self"},
	}
	for _, c := range []struct {
		t    peerTarget
		want string
	}{
		{peerTarget{kind: fwdEmulator, avd: "Pixel_9"}, "[10]"},
		{peerTarget{kind: fwdEmulator, console: 5554}, "[10]"},
		{peerTarget{kind: fwdEmulator, avd: "Other"}, "[11]"},
		{peerTarget{kind: fwdBrowser, profile: "/p/lease-1/"}, "[20 21]"},
		{peerTarget{kind: fwdBrowser}, "[]"},
		{peerTarget{kind: fwdSimulator}, "[]"},
		{peerTarget{kind: fwdPhysical}, "[]"},
	} {
		if got := fmt.Sprint(resolvePeerPIDs(table, c.t)); got != c.want {
			t.Errorf("%+v: %s, want %s", c.t, got, c.want)
		}
	}
	env := forwardEnv(t)
	if tg, _ := env.s.peerTargetOf(daemon.DeviceInfo{ID: "emulator-5556", Name: "Pixel_9", Kind: "emulator"}, fwdEmulator, "l"); tg.console != 5556 || tg.avd != "Pixel_9" {
		t.Fatalf("emulator target %+v", tg)
	}
	if tg, _ := env.s.peerTargetOf(daemon.DeviceInfo{ID: "browser-x"}, fwdBrowser, "l"); tg.profile != "" {
		t.Fatalf("browser target without a pool %+v", tg)
	}
	if baseName(nil) != "" {
		t.Fatal("baseName")
	}
}

// The platform's own reads: this process holds the client end of a
// loopback connection it made, and the check finds it among its own pid.
func TestForward_PlatformPeerCheck(t *testing.T) {
	reads := platformPeerReads()
	table, err := reads.procs(func(string) bool { return true })
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("no process table here:", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	self := os.Getpid()
	bare, err := reads.procs(func(string) bool { return false })
	for _, p := range bare {
		if len(p.args) > 0 {
			t.Fatalf("read the arguments of %d (%s), no root", p.pid, p.name)
		}
	}
	if err != nil || len(bare) == 0 {
		t.Fatalf("%d processes: %v", len(bare), err)
	}
	var found bool
	for _, p := range table {
		if p.pid == self {
			found = p.ppid > 0 && len(p.args) > 0
		}
	}
	if !found {
		t.Fatalf("this process is not in the table (%d processes)", len(table))
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	srv, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	peer, local := addrPort(srv.RemoteAddr()), addrPort(srv.LocalAddr())
	ok, err := reads.owner().owns(t.Context(), []int{self}, peer, local)
	if !ok || err != nil {
		t.Fatalf("this process's own connection: %v %v", ok, err)
	}
	ok, _ = reads.owner().owns(t.Context(), []int{1}, peer, local)
	if ok {
		t.Fatal("pid 1 holds this process's connection")
	}
}

// U5: every lease end closes the lease's listeners and connections, an
// open connection does not hold the end up, and a suspended lease's
// forwards close too.
func TestForward_ClosedAtEveryLeaseEnd(t *testing.T) {
	env := forwardEnv(t)
	env.mu.Lock()
	env.emuAVD = "Pixel_9"
	env.mu.Unlock()
	fwd := []string{daemon.RequirePortForward}
	open := func(device string) (daemon.LeaseResult, daemon.Forward, net.Conn) {
		t.Helper()
		l := env.lease(env.remote, daemon.LeaseRequest{Device: device, Require: fwd, TTLSec: 600})
		fw := addForward(t, env.remote, device, l.Lease.ID, "")
		f := forwardOf(t, env, l.Lease.ID, fw.ID)
		br := attachBroker(t, f)
		_ = br
		c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(fw.DevicePort))
		if err != nil {
			t.Fatal(err)
		}
		// The connection is carried, then left open.
		_, _ = c.Write([]byte("x"))
		buf := make([]byte, 6)
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "echo:x" {
			t.Fatalf("carried %q %v", buf, err)
		}
		return *l, fw, c
	}
	closed := func(what string, fw daemon.Forward, c net.Conn) {
		t.Helper()
		_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
		if _, err := c.Read(make([]byte, 1)); err == nil {
			t.Errorf("%s: the open connection stayed", what)
		}
		_ = c.Close()
		if fwdListening(fw.DevicePort) {
			t.Errorf("%s: the listener stayed", what)
		}
	}
	// Released: the answer does not wait for the open connection.
	l, fw, c := open("SIM-UP")
	start := time.Now()
	if _, err := env.remote.ReleaseLease(t.Context(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > 1500*time.Millisecond {
		t.Fatalf("release took %v", took)
	}
	closed("released", fw, c)
	// Expired.
	l, fw, c = open("SIM-UP")
	env.clock.advance(11 * time.Minute)
	env.sweep()
	closed("expired", fw, c)
	// Device stopped and deleted under the lease.
	for _, deleted := range []bool{false, true} {
		l, fw, c = open("SIM-UP")
		if de := env.s.DeviceStopped(t.Context(), deleted, "SIM-UP"); de != nil {
			t.Fatal(de)
		}
		closed(fmt.Sprintf("device stopped (deleted %v)", deleted), fw, c)
	}
	// Removed, attach failed and cloud released, as endLease ends them.
	for _, reason := range []string{endRemoved, endAttachFailed, endCloudReleased} {
		l, fw, c = open("emulator-5554")
		if err := env.s.endLease(leaseEntryOf(t, env, l.Lease.ID), reason); err != nil {
			t.Fatal(err)
		}
		closed(reason, fw, c)
	}
	_ = l
}

// U2, U5: an emulator lease restored after a restart, which the hub holds
// under its AVD, keeps its portForward requirement, starts with no forwards
// and forwards again, also when the emulator came back on another serial.
// The serial it had is no longer the lease's, whatever runs there now.
func TestForward_RestoredEmulatorLease(t *testing.T) {
	const former = "emulator-5554"
	for _, serial := range []string{former, "emulator-5556"} {
		t.Run(serial, func(t *testing.T) {
			env := forwardEnv(t)
			device := daemon.DeviceInfo{ID: serial, Platform: "android", Kind: "emulator", Name: "Pixel_9", State: "device", Ready: true}
			env.phones = []daemon.DeviceInfo{device}
			if serial != former {
				env.phones = append(env.phones, daemon.DeviceInfo{ID: former, Platform: "android", Kind: "emulator", Name: "Other", State: "device", Ready: true})
			}
			saved := leaseRecord{Lease: daemon.Lease{ID: "restored", Device: former, State: daemon.LeaseActive, StartsAt: env.at(-time.Minute), ExpiresAt: env.at(time.Hour)},
				AVD: avdKey(device), Shared: true, Require: []string{daemon.RequirePortForward}}
			loadRestartState(t, env, leaseFile{Version: 2, Leases: []leaseRecord{saved}})
			path := "/v1/devices/" + serial + "/forwards"
			list := func() (out daemon.ForwardsResult) {
				t.Helper()
				code, e, data := fwdCall(t, env.remote, http.MethodGet, path, "restored", nil)
				if code != http.StatusOK || e != nil || json.Unmarshal(data, &out) != nil {
					t.Fatalf("list %d %v %s", code, e, data)
				}
				return out
			}
			if got := list(); len(got.Forwards) != 0 {
				t.Fatalf("a restored lease starts with %+v", got.Forwards)
			}
			f := addForward(t, env.remote, serial, "restored", "again")
			if f.Device != serial || f.DeviceHost != emulatorHostAlias {
				t.Fatalf("forward %+v", f)
			}
			attachBroker(t, forwardOf(t, env, "restored", f.ID))
			if got, err := roundTrip(f.DevicePort, "x"); err != nil || got != "echo:x" {
				t.Fatalf("carried %q %v", got, err)
			}
			if got := list(); len(got.Forwards) != 1 || got.Forwards[0].ID != f.ID {
				t.Fatalf("list %+v", got.Forwards)
			}
			if code, e, _ := fwdCall(t, env.remote, http.MethodDelete, path+"/"+f.ID, "restored", nil); code != http.StatusOK || e != nil {
				t.Fatalf("delete %d %v", code, e)
			}
			if serial != former {
				code, e, _ := fwdCall(t, env.remote, http.MethodPost, "/v1/devices/"+former+"/forwards", "restored", nil)
				wantCode(t, "the serial it had", code, e, http.StatusNotFound, daemon.CodeDeviceNotFound)
			}
		})
	}
}

// U5: with a broker that never reads, a release answers within 1.5 s and
// no forward write happens under the lease locks; a hub stop with 6
// stalled forwards on a durable lease suspends it within
// leaseShutdownWait, and the restored lease has none.
func TestForward_StalledBrokers(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	fw := addForward(t, env.remote, "SIM-UP", sim.Lease.ID, "")
	f := forwardOf(t, env, sim.Lease.ID, fw.ID)
	stalledBroker(t, f)
	// The locks stay free while the release waits on the stalled write.
	var lockWaits []time.Duration
	probes := 0
	stop := make(chan struct{})
	probed := make(chan struct{})
	go func() {
		defer close(probed)
		for {
			select {
			case <-stop:
				return
			default:
			}
			t0 := time.Now()
			// Each lock is taken as a probe that it is free.
			env.s.leaseMu.Lock()
			probes++
			env.s.leaseMu.Unlock()
			env.s.leases.mu.Lock()
			probes++
			env.s.leases.mu.Unlock()
			lockWaits = append(lockWaits, time.Since(t0))
			time.Sleep(20 * time.Millisecond)
		}
	}()
	start := time.Now()
	if _, err := env.remote.ReleaseLease(t.Context(), sim.Lease.ID); err != nil {
		t.Fatal(err)
	}
	took := time.Since(start)
	close(stop)
	<-probed
	if took > 1500*time.Millisecond {
		t.Fatalf("release with a stalled broker took %v", took)
	}
	if probes == 0 {
		t.Fatal("no lock probe ran")
	}
	for _, w := range lockWaits {
		if w > 300*time.Millisecond {
			t.Fatalf("a lease lock was held %v during the release", w)
		}
	}
	if fwdListening(fw.DevicePort) {
		t.Fatal("the listener stayed")
	}
	// Hub stop: six stalled forwards on a durable lease.
	sim = env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	var ports []int
	for range maxForwardsPerLease {
		fw := addForward(t, env.remote, "SIM-UP", sim.Lease.ID, "")
		stalledBroker(t, forwardOf(t, env, sim.Lease.ID, fw.ID))
		ports = append(ports, fw.DevicePort)
	}
	state := stateOnDisk(t, env.s.Server)
	start = time.Now()
	env.s.Server.Server.Shutdown("signal TERM")
	<-env.s.Done()
	if took := time.Since(start); took > leaseShutdownWait {
		t.Fatalf("hub stop took %v", took)
	}
	for _, p := range ports {
		if fwdListening(p) {
			t.Fatalf("port %d stayed open past the stop", p)
		}
	}
	env2 := forwardEnv(t)
	loadRestartState(t, env2, state)
	code, _, data := fwdCall(t, env2.remote, http.MethodGet, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	var list daemon.ForwardsResult
	if code != http.StatusOK || json.Unmarshal(data, &list) != nil || len(list.Forwards) != 0 {
		t.Fatalf("restored lease's forwards: %d %s", code, data)
	}
}

// A lease that ends while a forward's listener opens keeps none.
func TestForward_CreateRacesTheEnd(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	e := leaseEntryOf(t, env, sim.Lease.ID)
	pool := env.s.fwd.ports
	var bound atomic.Int32
	pool.listen = func(addr string) (net.Listener, error) {
		// The lease ends as the listener binds.
		if err := env.s.endLease(e, endReleased); err != nil {
			t.Error(err)
		}
		bound.Add(1)
		return net.Listen("tcp", addr)
	}
	code, de, _ := fwdCall(t, env.remote, http.MethodPost, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	wantCode(t, "a forward on an ending lease", code, de, http.StatusConflict, daemon.CodeLeaseExpired)
	pool.mu.Lock()
	used := len(pool.used)
	pool.mu.Unlock()
	if bound.Load() != 1 || used != 0 {
		t.Fatalf("bound %d, %d ports still used", bound.Load(), used)
	}
	// A live lease whose forwards were taken off (its end has begun)
	// answers as an ended one, and no port is used.
	pool.listen = func(addr string) (net.Listener, error) {
		bound.Add(1)
		return net.Listen("tcp", addr)
	}
	sim = env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	e = leaseEntryOf(t, env, sim.Lease.ID)
	env.s.leases.mu.Lock()
	e.fwd.taken = true
	env.s.leases.mu.Unlock()
	code, de, _ = fwdCall(t, env.remote, http.MethodPost, "/v1/devices/SIM-UP/forwards", sim.Lease.ID, nil)
	wantCode(t, "a forward on a lease whose forwards were taken", code, de, http.StatusConflict, daemon.CodeLeaseExpired)
	if bound.Load() != 1 {
		t.Fatal("a port was bound for it")
	}
}

// A creation whose caller has gone keeps no forward: nobody would know its
// id, and it would hold its port and its slot until the lease ends.
func TestForward_CreateWithoutItsCaller(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	e := leaseEntryOf(t, env, sim.Lease.ID)
	ctx, leave := context.WithCancel(t.Context())
	env.s.fwd.ports.listen = func(addr string) (net.Listener, error) {
		leave()
		return net.Listen("tcp", addr)
	}
	r := httptest.NewRequest(http.MethodPost, "/v1/devices/SIM-UP/forwards", nil).WithContext(ctx)
	r.SetPathValue("id", "SIM-UP")
	w := httptest.NewRecorder()
	env.s.handleCreateForward(w, r, e)
	env.s.leases.mu.Lock()
	held, creating := len(e.fwd.byID), e.fwd.creating
	env.s.leases.mu.Unlock()
	env.s.fwd.ports.mu.Lock()
	used := len(env.s.fwd.ports.used)
	env.s.fwd.ports.mu.Unlock()
	if held != 0 || creating != 0 || used != 0 || w.Code == http.StatusOK {
		t.Fatalf("answered %d; %d forwards held, %d being made, %d ports used", w.Code, held, creating, used)
	}
}

// A browser whose profile cannot be named has no processes to admit: its
// forward is refused with the reason, and takes no port.
func TestForward_BrowserWithoutAProfile(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON(), func(c *daemon.Config) { c.ForwardPorts = forwardRange(t, 5) })
	env.s.fwd.reads = &fakeReads{}
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "browser-generic-1", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	root := env.pool.ProfileRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	code, e, _ := fwdCall(t, env.remote, http.MethodPost, "/v1/devices/browser-generic-1/forwards", l.Lease.ID, nil)
	wantCode(t, "a browser without a profile", code, e, http.StatusInternalServerError, daemon.CodeInternal)
	if !strings.Contains(e.Message, "refusing the profile root") {
		t.Fatalf("sentence %q", e.Message)
	}
	env.s.fwd.ports.mu.Lock()
	used := len(env.s.fwd.ports.used)
	env.s.fwd.ports.mu.Unlock()
	if used != 0 {
		t.Fatalf("%d ports used", used)
	}
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	addForward(t, env.remote, "browser-generic-1", l.Lease.ID, "")
}

// A connection one of the browser's own processes holds is admitted, with
// no guard's record and without waiting for one: a browser a local caller
// leased has no guard.
func TestForward_BrowserOwnConnection(t *testing.T) {
	reads := &fakeReads{}
	reads.set([]proc{
		{pid: 20, ppid: 1, name: "Google Chrome", args: []string{"/Chrome", "--user-data-dir=/p/lease-1"}},
		{pid: 21, ppid: 20, name: "Google Chrome He", args: []string{"/Chrome Helper", "--type=utility"}},
		{pid: 30, ppid: 1, name: "Google Chrome", args: []string{"/Chrome", "--user-data-dir=/p/lease-2"}},
	}, map[int]int{50001: 21, 50002: 30})
	f := &forward{kind: fwdBrowser, scope: "lease-1", port: 41000, peers: newPeerSet(reads, peerTarget{kind: fwdBrowser, profile: "/p/lease-1"})}
	admit := func(from int, wait time.Duration) (bool, time.Duration) {
		ctx, cancel := context.WithTimeout(t.Context(), wait)
		defer cancel()
		start := time.Now()
		ok := f.admit(ctx, fakeConn{remote: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: from}, local: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 41000}})
		return ok, time.Since(start)
	}
	if ok, took := admit(50001, 5*time.Second); !ok || took > time.Second {
		t.Errorf("the browser's own process: admitted %v after %v", ok, took)
	}
	if ok, _ := admit(50002, forwardCheckDeadline); ok {
		t.Error("another lease's browser was admitted")
	}
}

// U15: a browser forward allows its lease's browser exactly
// 127.0.0.1:<devicePort>, until it closes.
func TestForward_BrowserGuardAllow(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	e := leaseEntryOf(t, env, sim.Lease.ID)
	d := daemon.DeviceInfo{ID: "browser-generic-1", Platform: "web", Kind: daemon.BrowserKind}
	f, de := env.s.openForward(t.Context(), d, fwdBrowser, e, "")
	if de != nil {
		t.Fatal(de)
	}
	lo := net.IPv4(127, 0, 0, 1)
	if f.host != "127.0.0.1" || netguard.ReasonAtScope(e.id, lo, f.port) != "" {
		t.Fatalf("the lease's browser is refused its forward (%s:%d)", f.host, f.port)
	}
	if netguard.ReasonAtScope("another-lease", lo, f.port) == "" || netguard.ReasonAtScope(e.id, lo, f.port+1) == "" || netguard.ReasonAt(lo, f.port) == "" {
		t.Fatal("the allow reaches past its lease or its port")
	}
	f.close(wire.EndedRemoved)
	if netguard.ReasonAtScope(e.id, lo, f.port) == "" {
		t.Fatal("the allow outlived the forward")
	}
}

// U45: a forward on an Android phone reads its address again: one found
// is bound for; none found clears the stored one and refuses the forward;
// a read already running leaves the stored one in use and its outcome to
// it. Traffic shaping keeps answering after each.
func TestForward_AndroidAddressRead(t *testing.T) {
	env := newPrepEnv(t, func(c *daemon.Config) { c.ForwardPorts = forwardRange(t, 10) })
	env.s.fwd.routeAddr = func(net.IP) (net.IP, error) { return net.IPv4(127, 0, 0, 1), nil }
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	admin := env.front("admin", permsUse)
	l := env.lease(admin, daemon.LeaseRequest{Device: "PIXEL-1", Require: []string{daemon.RequirePortForward}, TTLSec: 7200})
	shells := env.shells.Load()
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		return "3: wlan0    inet 192.168.100.105/24 brd 192.168.100.255 scope global wlan0\n", nil
	})
	fw := addForward(t, admin, "PIXEL-1", l.Lease.ID, "metro")
	f := forwardOf(t, env.hubEnv, l.Lease.ID, fw.ID)
	if at := addrPort(f.ln.Addr()).Addr(); at.String() != "127.0.0.1" {
		t.Fatalf("listens on %s, not on the node's address toward the phone", at)
	}
	if env.shells.Load() != shells+1 || f.source.String() != "192.168.100.105" || fw.DeviceHost != "127.0.0.1" || env.device("PIXEL-1").Address.IPv4 != "192.168.100.105" {
		t.Fatalf("a read that finds an address: %d shells, source %s, %+v", env.shells.Load()-shells, f.source, fw)
	}
	shapingAnswers(t, env)
	// None found: the stored address is cleared, the forward refused, and
	// the phone lists portForward false.
	env.setADB(func(ctx context.Context, serial string) (string, error) { return wlan0NoIP, nil })
	code, de, _ := fwdCall(t, admin, http.MethodPost, "/v1/devices/PIXEL-1/forwards", l.Lease.ID, nil)
	wantCode(t, "no address", code, de, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	if !strings.Contains(de.Message, "PIXEL-1 cannot forward ports: no known address") {
		t.Fatalf("sentence %q", de.Message)
	}
	if d := env.device("PIXEL-1"); d.Address != nil || d.PortForward || d.PortForwardReason != "no known address" {
		t.Fatalf("after a read that found none: %+v %v %q", d.Address, d.PortForward, d.PortForwardReason)
	}
	shapingAnswers(t, env)
	// A read already running: the forward uses the stored address and
	// does not wait; the running read's outcome stands.
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		return "3: wlan0    inet 192.168.100.106/24 brd 192.168.100.255 scope global wlan0\n", nil
	})
	if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusOK || e != nil {
		t.Fatalf("read: %d %v", code, e)
	}
	block := make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		<-block
		return "3: wlan0    inet 192.168.100.107/24 brd 192.168.100.255 scope global wlan0\n", nil
	})
	done := make(chan int)
	go func() {
		code, _, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address")
		done <- code
	}()
	waitFor(t, func() bool {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.recs["PIXEL-1"].running
	})
	fw2 := addForward(t, admin, "PIXEL-1", l.Lease.ID, "during a read")
	if src := forwardOf(t, env.hubEnv, l.Lease.ID, fw2.ID).source.String(); src != "192.168.100.106" {
		t.Fatalf("during a read the forward used %s", src)
	}
	close(block)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("the running read: %d", code)
	}
	if d := env.device("PIXEL-1"); d.Address == nil || d.Address.IPv4 != "192.168.100.107" {
		t.Fatalf("the running read's outcome: %+v", d.Address)
	}
	shapingAnswers(t, env)
	// No route to the phone's address: refused.
	env.s.fwd.routeAddr = func(net.IP) (net.IP, error) { return nil, errors.New("no route") }
	code, de, _ = fwdCall(t, admin, http.MethodPost, "/v1/devices/PIXEL-1/forwards", l.Lease.ID, nil)
	wantCode(t, "no route", code, de, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	env.settled()
	if ip, err := routeAddr(net.IPv4(127, 0, 0, 1)); err != nil || !ip.IsLoopback() {
		t.Fatalf("routeAddr to loopback: %v %v", ip, err)
	}
}

// An iPhone's forward is its stored address's, WebDriverAgent's answer:
// nothing is read with adb for it.
func TestForward_IPhoneAddress(t *testing.T) {
	env := newPrepEnv(t, func(c *daemon.Config) { c.ForwardPorts = forwardRange(t, 10) })
	env.s.fwd.routeAddr = func(net.IP) (net.IP, error) { return net.IPv4(127, 0, 0, 1), nil }
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	admin := env.front("admin", permsUse)
	l := env.lease(admin, daemon.LeaseRequest{Device: "IPHONE-1", Require: []string{daemon.RequirePortForward}, TTLSec: 7200})
	shells := env.shells.Load()
	fw := addForward(t, admin, "IPHONE-1", l.Lease.ID, "metro")
	f := forwardOf(t, env.hubEnv, l.Lease.ID, fw.ID)
	if n := env.shells.Load() - shells; n != 0 || f.source.String() != iphoneIP {
		t.Errorf("%d adb reads, source %s, want none and %s", n, f.source, iphoneIP)
	}
	if at := addrPort(f.ln.Addr()).Addr(); at.String() != "127.0.0.1" {
		t.Errorf("listens on %s, not on the node's address toward the phone", at)
	}
	if d := env.device("IPHONE-1"); d.Address == nil || d.Address.IPv4 != iphoneIP {
		t.Errorf("listed at %+v after the forward, want %s", d.Address, iphoneIP)
	}
}

// A phone whose address changed during the lease is admitted from the
// address the node holds for it now, and a connection from any other is
// closed with a line that names both.
func TestForward_AddressChanges(t *testing.T) {
	env := newPrepEnv(t, func(c *daemon.Config) { c.ForwardPorts = forwardRange(t, 10) })
	env.s.fwd.routeAddr = func(net.IP) (net.IP, error) { return net.IPv4(127, 0, 0, 1), nil }
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	logged := captureLog(t)
	admin := env.front("admin", permsUse)
	l := env.lease(admin, daemon.LeaseRequest{Device: "IPHONE-1", Require: []string{daemon.RequirePortForward}, TTLSec: 7200})
	f := forwardOf(t, env.hubEnv, l.Lease.ID, addForward(t, admin, "IPHONE-1", l.Lease.ID, "metro").ID)
	const moved = "192.168.100.77"
	from := func(ip string) bool {
		return f.admit(t.Context(), fakeConn{remote: &net.TCPAddr{IP: net.ParseIP(ip), Port: 5000}, local: f.ln.Addr()})
	}
	if !from(iphoneIP) || from(moved) {
		t.Fatal("before the change only the phone's address is admitted")
	}
	if want := "closed a connection from " + moved + ": IPHONE-1's address is " + iphoneIP; !strings.Contains(logged(), want) {
		t.Fatalf("the log lacks %q", want)
	}
	env.s.prep.mu.Lock()
	env.s.prep.recs["IPHONE-1"].address = &daemon.DeviceAddress{IPv4: moved}
	env.s.prep.mu.Unlock()
	if !from(moved) || from(iphoneIP) {
		t.Fatal("after the change only the new address is admitted")
	}
}

// A phone that is still being prepared has no address yet, which a
// forwarding lease does not take for one that can never forward: it is
// DEVICE_IN_USE with the preparation's reason, as a plain lease is.
func TestForward_LeaseOfAPreparingPhone(t *testing.T) {
	env := newPrepEnv(t)
	release := make(chan struct{})
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		<-release
		attached()
		return statusWithIP(iphoneIP), nil
	})
	if d := env.device("IPHONE-1"); d.Address != nil || d.Prep == nil || d.Prep.State != daemon.PrepPreparing {
		t.Fatalf("%+v %+v", d.Address, d.Prep)
	}
	byID := daemon.LeaseRequest{Device: "IPHONE-1", Require: []string{daemon.RequirePortForward}, TTLSec: 60}
	bySelector := daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: "IPHONE-1"}, Require: byID.Require, TTLSec: 60}
	_, err := env.remote.AcquireLease(t.Context(), byID)
	if de := wantErrCode(t, err, daemon.CodeDeviceInUse); !strings.Contains(de.Message, "device IPHONE-1 is preparing (webdriveragent") {
		t.Errorf("by id: %v", de)
	}
	_, err = env.remote.AcquireLease(t.Context(), bySelector)
	wantErrCode(t, err, daemon.CodeDeviceInUse)
	close(release)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.lease(env.remote, bySelector)
}

// shapingAnswers checks the phone's traffic-shaping listing still
// answers as its address says.
func shapingAnswers(t *testing.T, env *prepEnv) {
	t.Helper()
	d := env.device("PIXEL-1")
	prep, addr, _ := env.s.prepFor("PIXEL-1")
	if (addr == nil) != (d.Address == nil) || (d.Prep == nil) != (prep == nil) {
		t.Fatalf("listing and preparation disagree: %+v %+v", d.Address, addr)
	}
}

// U4, U15: a browser forward carries the connection its lease's guard made,
// though no browser process holds it, and closes any other process's, any
// other lease's guard's, and an unrecorded one, within the check's deadline.
func TestForward_BrowserGuardConnection(t *testing.T) {
	env := forwardEnv(t)
	sim := env.lease(env.remote, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	e := leaseEntryOf(t, env, sim.Lease.ID)
	f, de := env.s.openForward(t.Context(), daemon.DeviceInfo{ID: "browser-generic-1", Platform: "web", Kind: daemon.BrowserKind}, fwdBrowser, e, "")
	if de != nil {
		t.Fatal(de)
	}
	defer f.close(wire.EndedRemoved)
	admitted := func(record func(from int)) (bool, time.Duration) {
		t.Helper()
		c, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(f.port)))
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		peer := addrPort(c.LocalAddr())
		record(int(peer.Port()))
		ctx, cancel := context.WithTimeout(t.Context(), forwardCheckDeadline)
		defer cancel()
		start := time.Now()
		ok, _ := f.admitsLoopback(ctx, peer, addrPort(c.RemoteAddr()))
		return ok, time.Since(start)
	}
	if ok, _ := admitted(func(from int) { netguard.ForwardDialed(e.id, f.port, from) }); !ok {
		t.Error("the lease's guard was refused")
	}
	if ok, _ := admitted(func(from int) {
		go func() { time.Sleep(30 * time.Millisecond); netguard.ForwardDialed(e.id, f.port, from) }()
	}); !ok {
		t.Error("a connection recorded just after it was accepted was refused")
	}
	for name, record := range map[string]func(int){
		"unrecorded":            func(int) {},
		"another lease's guard": func(from int) { netguard.ForwardDialed("another-lease", f.port, from) },
		"another port":          func(from int) { netguard.ForwardDialed(e.id, f.port+1, from) },
	} {
		if ok, took := admitted(record); ok || took > 2*time.Second {
			t.Errorf("%s: admitted %v in %v", name, ok, took)
		}
	}
}
