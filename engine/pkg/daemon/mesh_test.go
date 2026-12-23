package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeMesh records how the daemon uses its mesh.
type fakeMesh struct {
	mu       sync.Mutex
	wrapped  []bool
	started  atomic.Int32
	closed   atomic.Int32
	startErr error
	// block, when set, holds Start until it is closed (a long browse).
	block chan struct{}
}

func (f *fakeMesh) Handler(local http.Handler, tcp bool) http.Handler {
	f.mu.Lock()
	f.wrapped = append(f.wrapped, tcp)
	f.mu.Unlock()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/hub" {
			WriteJSON(w, http.StatusOK, HubStatusResult{Envelope: Envelope{OK: true}, Hub: HubStatus{Name: "fake", Peers: []HubPeer{}}})
			return
		}
		if r.URL.Path == "/v1/devices" {
			WriteJSON(w, http.StatusOK, DevicesResult{Envelope: Envelope{OK: true}, Devices: []DeviceInfo{{ID: "x@fake"}},
				Unreachable: []UnreachablePeer{{Hub: "gone", Error: "link down"}}})
			return
		}
		local.ServeHTTP(w, r)
	})
}

func (f *fakeMesh) Start(ctx context.Context, self Info) error {
	f.started.Add(1)
	if f.block != nil {
		select {
		case <-f.block:
		case <-ctx.Done():
		}
	}
	return f.startErr
}

func (f *fakeMesh) Close() { f.closed.Add(1) }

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

func TestServer_MeshFrontsBothListenersAndGatesReady(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var cleanups int32
	m := &fakeMesh{}
	ready := &syncBuf{}
	s := New(Config{Name: "meshd", HTTPAddr: "127.0.0.1:0", Token: "tk", Hub: NewTestHub(), HubName: "fake", Mesh: m, Ready: ready}, testDeps(&cleanups, 0))
	done := make(chan error, 1)
	go func() { done <- s.Run(context.Background()) }()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(ready.String(), "READY") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if m.started.Load() != 1 || len(m.wrapped) != 2 || m.wrapped[0] || !m.wrapped[1] {
		t.Fatalf("mesh: started %d, wrapped %v", m.started.Load(), m.wrapped)
	}
	c, err := Dial("meshd")
	if err != nil || c == nil {
		t.Fatal(err)
	}
	st, err := c.Hub(context.Background())
	if err != nil || st.Hub.Name != "fake" {
		t.Fatalf("hub: %+v %v", st, err)
	}
	res, err := c.DeviceList(context.Background(), "mock")
	if err != nil || len(res.Unreachable) != 1 || res.Devices[0].ID != "x@fake" {
		t.Fatalf("list: %+v %v", res, err)
	}
	tcp := NewHTTPClient("http://"+s.info.HTTPAddr, "tk", nil)
	if _, err := tcp.Hub(context.Background()); err != nil {
		t.Fatal(err)
	}
	s.Shutdown("test")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if m.closed.Load() != 1 {
		t.Fatal("mesh not closed on shutdown")
	}
	// The handlers tests use go through the mesh too.
	_ = s.Handler()
	_ = s.TCPHandler()
	if len(m.wrapped) != 4 {
		t.Fatalf("wrapped %v", m.wrapped)
	}
}

func TestServer_MeshRefusalStopsTheHub(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var cleanups int32
	m := &fakeMesh{startErr: Errorf(CodeHubNameTaken, "hub name %q is this hub's own name", "x")}
	ready := &syncBuf{}
	s := New(Config{Name: "meshr", HTTPAddr: "127.0.0.1:0", Token: "tk", Hub: NewTestHub(), Mesh: m, Ready: ready}, testDeps(&cleanups, 0))
	err := s.Run(context.Background())
	var e *Error
	if !errors.As(err, &e) || e.Code != CodeHubNameTaken || e.ExitCode() != 5 {
		t.Fatalf("run: %v", err)
	}
	if !strings.HasPrefix(ready.String(), "FAILED code=HUB_NAME_TAKEN ") || strings.Contains(ready.String(), "READY") {
		t.Fatalf("startup line: %q", ready.String())
	}
	if _, err := os.Stat(InfoPath("meshr")); !os.IsNotExist(err) {
		t.Fatal("run files left")
	}
	// A plain error becomes DAEMON_UNAVAILABLE.
	if asError(errors.New("x")).Code != CodeDaemonUnavailable {
		t.Fatal("asError")
	}
}

// A hub writes daemon.json only once its mesh has started. A second start
// of the same daemon in that window is refused by the run-dir lock before
// it touches the socket, so the first keeps its socket and starts.
func TestServer_SecondStartDuringTheMeshStart(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var cleanups int32
	m := &fakeMesh{block: make(chan struct{})}
	ready := &syncBuf{}
	s := New(Config{Name: "meshw", HTTPAddr: "127.0.0.1:0", Token: "tk", Hub: NewTestHub(), HubName: "fake", Mesh: m, Ready: ready}, testDeps(&cleanups, 0))
	done := make(chan error, 1)
	go func() { done <- s.Run(context.Background()) }()
	deadline := time.Now().Add(5 * time.Second)
	for m.started.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if m.started.Load() != 1 {
		t.Fatal("the mesh never started")
	}
	if info, _ := LiveInfo("meshw"); info != nil {
		t.Fatal("daemon.json written before the mesh started")
	}
	second := New(Config{Name: "meshw", HTTPAddr: "127.0.0.1:0", Token: "tk", Hub: NewTestHub(), HubName: "fake", Mesh: &fakeMesh{}}, testDeps(&cleanups, 0))
	secondDone := make(chan error, 1)
	go func() { secondDone <- second.Run(context.Background()) }()
	var err error
	select {
	case err = <-secondDone:
	case <-time.After(3 * time.Second):
		second.Shutdown("test")
		<-secondDone
		t.Fatal("a second start of a starting hub ran")
	}
	var e *Error
	if !errors.As(err, &e) || e.Code != CodeDaemonUnavailable || !strings.Contains(e.Message, "already running or starting") {
		t.Fatalf("second start: %v", err)
	}
	close(m.block)
	for !strings.Contains(ready.String(), "READY") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	c, err := Dial("meshw")
	if err != nil || c == nil {
		t.Fatalf("dial: %v", err)
	}
	if err := c.Ping(2 * time.Second); err != nil {
		t.Fatalf("the first hub lost its socket: %v", err)
	}
	s.Shutdown("test")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// The lock goes with the daemon: the name starts again.
	again := New(Config{Name: "meshw"}, testDeps(&cleanups, 0))
	go func() { done <- again.Run(context.Background()) }()
	deadline = time.Now().Add(5 * time.Second)
	for c, _ = Dial("meshw"); c == nil && time.Now().Before(deadline); c, _ = Dial("meshw") {
		time.Sleep(10 * time.Millisecond)
	}
	if c == nil {
		t.Fatal("the name did not start again")
	}
	again.Shutdown("test")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestSpawn_FailedLine(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "startup.log")
	_ = os.WriteFile(p, []byte("noise\nFAILED code=HUB_VERSION hub b speaks API 0\n"), 0o600)
	e := failedLine(p)
	if e == nil || e.Code != CodeHubVersion || e.Message != "hub b speaks API 0" {
		t.Fatalf("failed line: %+v", e)
	}
	_ = os.WriteFile(p, []byte("FAILED code=NOPE x\nREADY\n"), 0o600)
	if failedLine(p) != nil {
		t.Fatal("an unknown code")
	}
	if failedLine(filepath.Join(dir, "missing")) != nil {
		t.Fatal("missing file")
	}
}

func TestHostIPs(t *testing.T) {
	got := hostIPs(func() ([]net.Addr, error) {
		return []net.Addr{
			&net.IPNet{IP: net.ParseIP("127.0.0.1")}, &net.IPNet{IP: net.ParseIP("::1")},
			&net.IPNet{IP: net.ParseIP("fe80::1")}, &net.IPNet{IP: net.ParseIP("192.0.2.7")},
			&net.IPAddr{IP: net.ParseIP("2001:db8::7")}, &net.IPNet{IP: net.ParseIP("192.0.2.7")},
		}, nil
	})
	if strings.Join(got, ",") != "192.0.2.7,2001:db8::7" {
		t.Fatalf("hostIPs: %v", got)
	}
	if hostIPs(func() ([]net.Addr, error) { return nil, errors.New("no interfaces") }) != nil {
		t.Fatal("hostIPs on error")
	}
}

// A client confined to one node keeps that node's stale entry alone.
func TestDeviceListQuery_StaleOnNode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/hub" {
			WriteJSON(w, http.StatusOK, HubStatusResult{Envelope: Envelope{OK: true}, Hub: HubStatus{Name: "entry", Peers: []HubPeer{{Name: "aa"}, {Name: "bb"}}}})
			return
		}
		WriteJSON(w, http.StatusOK, DevicesResult{Envelope: Envelope{OK: true},
			Devices: []DeviceInfo{{ID: "1@aa", Stale: true}, {ID: "1@bb", Stale: true}, {ID: "1@entry"}},
			Stale:   []StalePeer{{Hub: "aa", Error: "slow"}, {Hub: "bb", Error: "slow"}}})
	}))
	defer srv.Close()
	c := NewHTTPClient(srv.URL, "", nil)
	c.node = "bb"
	got, err := c.DeviceListQuery(context.Background(), DeviceQuery{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Devices) != 1 || got.Devices[0].ID != "1@bb" || !got.Devices[0].Stale || len(got.Stale) != 1 || got.Stale[0].Hub != "bb" {
		t.Fatalf("confined to bb: %+v", got)
	}
}

// The listings a client asks with each of its leases are merged per hub: a
// fresh answer wins over a stale one, and a stale one over none.
func TestDeviceListQuery_StaleAcrossLeases(t *testing.T) {
	dev := func(id string, stale bool) DeviceInfo { return DeviceInfo{ID: id, Name: id, Stale: stale} }
	const older, newer = "2026-12-23T10:00:00Z", "2026-12-23T10:00:07Z"
	pages := map[string]DevicesResult{
		// Asked with aa's own lease: aa answered it, bb and cc did not.
		"1": {Devices: []DeviceInfo{dev("1@aa", true), dev("gone@aa", true), dev("1@bb", true)},
			Stale:       []StalePeer{{Hub: "aa", Error: "slow", ListedAt: older}, {Hub: "bb", Error: "slow", ListedAt: older}},
			Unreachable: []UnreachablePeer{{Hub: "cc", Error: "slow"}, {Hub: "dd", Error: "slow"}}},
		"2": {Devices: []DeviceInfo{dev("1@aa", false), dev("1@bb", true), dev("1@cc", true)},
			Stale: []StalePeer{{Hub: "bb", Error: "slower", ListedAt: newer}, {Hub: "cc", Error: "slow", ListedAt: older}}},
		"3": {Devices: []DeviceInfo{dev("1@aa", true), dev("1@bb", true)},
			Stale:       []StalePeer{{Hub: "aa", Error: "slow", ListedAt: newer}, {Hub: "bb", Error: "slow", ListedAt: older}},
			Unreachable: []UnreachablePeer{{Hub: "cc", Error: "slow"}, {Hub: "dd", Error: "slow"}}},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(pages[r.Header.Get(HeaderLease)])
	}))
	defer srv.Close()
	c := NewHTTPClient(srv.URL, "", nil)
	c.StoredLeases = func() []string { return []string{"1", "2", "3"} }
	got, err := c.DeviceList(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	want := &DevicesResult{
		Devices:     []DeviceInfo{dev("1@aa", false), dev("1@bb", true), dev("1@cc", true)},
		Stale:       []StalePeer{{Hub: "bb", Error: "slower", ListedAt: newer}, {Hub: "cc", Error: "slow", ListedAt: older}},
		Unreachable: []UnreachablePeer{{Hub: "dd", Error: "slow"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("merged\n%+v\nwant\n%+v", got, want)
	}
}

// A hub that answered one page with nothing to list, as --available once its
// phones are leased, is not stale on the other.
func TestMergeDevicePages_AnsweredWithNothing(t *testing.T) {
	stale := DevicesResult{Devices: []DeviceInfo{{ID: "a@hub-a", Stale: true}}, Stale: []StalePeer{{Hub: "hub-a", ListedAt: "2026-12-31T10:00:00Z"}}}
	silent := DevicesResult{Unreachable: []UnreachablePeer{{Hub: "hub-a"}}}
	for name, pages := range map[string][]DevicesResult{"after": {stale, {}}, "before": {{}, stale}, "beside a silent page": {silent, stale, {}}} {
		if got := mergeDevicePages(pages); len(got.Devices) != 0 || len(got.Stale) != 0 {
			t.Errorf("%s: %+v", name, got)
		}
	}
	if got := mergeDevicePages([]DevicesResult{stale, silent}); len(got.Devices) != 1 || len(got.Stale) != 1 || len(got.Unreachable) != 0 {
		t.Errorf("with no answer at all: %+v", got)
	}
}

// A stale hub's devices are of the listing its listedAt is of.
func TestMergeDevicePages_StaleFromTheNewestPage(t *testing.T) {
	page := func(at string, ids ...string) DevicesResult {
		res := DevicesResult{Stale: []StalePeer{{Hub: "hub-a", ListedAt: at}}}
		for _, id := range ids {
			res.Devices = append(res.Devices, DeviceInfo{ID: id + "@hub-a", Stale: true, State: at})
		}
		return res
	}
	older, newer := page("2026-12-31T10:00:00Z", "gone", "kept"), page("2026-12-31T10:08:00Z", "kept")
	for name, pages := range map[string][]DevicesResult{"older first": {older, newer}, "newer first": {newer, older}} {
		if got := mergeDevicePages(pages); !reflect.DeepEqual(got.Devices, newer.Devices) || !reflect.DeepEqual(got.Stale, newer.Stale) {
			t.Errorf("%s: %+v", name, got)
		}
	}
}
