package cli

import (
	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/hubd"

	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/tlspin"
)

// findLease is the lease on file to use for device on one hub.
func findLease(hub, device string) *leaseRecord {
	return currentLease(leasesFor(hub), device, time.Now())
}

func TestLeaseFile_RecordFindDropPrune(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	if loadLeases() != nil || findLease("h", "d") != nil {
		t.Fatal("empty home has no leases")
	}
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	recordLease("http://a:7433", daemon.Lease{ID: "l1", Device: "d1", ExpiresAt: future, TTLSec: 600})
	recordLease("http://a:7433", daemon.Lease{ID: "l2", Device: "d2", ExpiresAt: future})
	recordLease("unix:hub", daemon.Lease{ID: "l3", Device: "d1", ExpiresAt: future})
	// Re-recording a lease id replaces its entry.
	recordLease("http://a:7433", daemon.Lease{ID: "l1", Device: "d1", ExpiresAt: future, TTLSec: 900})
	if r := findLease("http://a:7433", "d1"); r == nil || r.ID != "l1" || r.TTLSec != 900 {
		t.Fatalf("find: %+v", r)
	}
	if len(leasesFor("http://a:7433")) != 2 || len(leasesFor("unix:hub")) != 1 {
		t.Fatalf("per hub: %+v", loadLeases())
	}
	st, err := os.Stat(leasesPath())
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("mode: %v %v", st, err)
	}
	dropLease("http://a:7433", "l1")
	if findLease("http://a:7433", "d1") != nil || findLease("unix:hub", "d1") == nil {
		t.Fatal("drop removes only that hub's entry")
	}
	// An entry whose recorded expiry is a week past is pruned on read.
	recordLease("http://a:7433", daemon.Lease{ID: "old", Device: "d9", ExpiresAt: time.Now().Add(-8 * 24 * time.Hour).UTC().Format(time.RFC3339)})
	if findLease("http://a:7433", "d9") != nil {
		t.Fatal("stale entry not pruned")
	}
	// An unreadable file is ignored.
	_ = os.WriteFile(leasesPath(), []byte("{"), 0o600)
	if loadLeases() != nil {
		t.Fatal("bad JSON")
	}
}

// A home whose lock file cannot be locked (a filesystem without flock)
// still records the lease, unlocked, with a warning.
func TestLeaseFile_RecordsWhenTheLockFails(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	if err := os.MkdirAll(leasesPath()+".lock", 0o700); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	recordLease("unix:hub", daemon.Lease{ID: "l1", Device: "d1", ExpiresAt: future})
	if r := findLease("unix:hub", "d1"); r == nil || r.ID != "l1" {
		t.Fatalf("lease not recorded without the lock: %+v", r)
	}
}

func TestLease_Printing(t *testing.T) {
	if untilExpiry("nope") != "?" || untilExpiry(time.Now().Add(-time.Minute).Format(time.RFC3339)) != "expired" {
		t.Fatal("untilExpiry")
	}
	if !strings.HasSuffix(untilExpiry(time.Now().Add(90*time.Second).Format(time.RFC3339)), "s") {
		t.Fatal("time left")
	}
	if h := defaultHolder(); h == "" {
		t.Fatal("holder")
	}
	if (&daemonOpts{lease: leaseOpts{holder: "me"}}).holder() != "me" || daemon.HolderName("") != "another client" {
		t.Fatal("holder names")
	}
	var b bytes.Buffer
	printDevices(&b, []daemon.DeviceInfo{
		{ID: "a", Platform: "mock", Lease: &daemon.DeviceLease{Holder: "bob", ExpiresAt: time.Now().Add(time.Minute).Format(time.RFC3339)}, Attached: true},
		{ID: "b", Platform: "mock", Available: true, MaxSec: 3600},
		{ID: "c", Platform: "mock"},
	})
	out := b.String()
	if !strings.Contains(out, "LEASE") || !strings.Contains(out, "bob (") || !strings.Contains(out, "available") {
		t.Fatalf("lease column:\n%s", out)
	}
	b.Reset()
	printDevices(&b, []daemon.DeviceInfo{{ID: "a", Platform: "mock", Available: true}})
	if strings.Contains(b.String(), "LEASE") {
		t.Fatal("no LEASE column off a hub")
	}
}

func TestMockDevices(t *testing.T) {
	t.Setenv(envMockDevices, "")
	if mockDevices() != nil || isMockDevice("mock-1") {
		t.Fatal("unset lists none")
	}
	if devs := daemonListDevices("mock"); len(devs) != 0 {
		t.Fatalf("mock listing: %+v", devs)
	}
	t.Setenv(envMockDevices, "mock-1, mock-2,")
	devs := daemonListDevices("mock")
	if len(devs) != 2 || devs[1].ID != "mock-2" || !devs[0].Ready || devs[0].Platform != "mock" {
		t.Fatalf("listed: %+v", devs)
	}
	if !isMockDevice("mock-2") || isMockDevice("mock-3") {
		t.Fatal("isMockDevice")
	}
	if rc := attachToRunConfig("mock-1", daemon.AttachConfig{}); rc.Platform != "mock" {
		t.Fatalf("a listed mock attaches as mock: %q", rc.Platform)
	}
	if devs := daemonListDevices("web"); devs != nil {
		t.Fatal("web")
	}
}

// leaseHub is an in-process hub with the mock driver, reached over TCP.
func leaseHub(t *testing.T) (*daemon.Server, string) {
	t.Helper()
	return leaseHubListing(t, nil)
}

// leaseHubListing is leaseHub listing mock-1 plus, while extra reports
// true, mock-7.
func leaseHubListing(t *testing.T, extra *atomic.Bool) (*daemon.Server, string) {
	t.Helper()
	t.Setenv(daemon.EnvHome, t.TempDir())
	deps := daemon.Deps{
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			return mock.New(mock.Config{Platform: "mock", DeviceID: id}), daemon.DriverInfo{DriverName: "mock", Platform: "mock"}, func() {}, nil
		},
		ListDevices: func(string) []daemon.DeviceInfo {
			devs := []daemon.DeviceInfo{{ID: "mock-1", Platform: "mock", Kind: "device", Ready: true}}
			if extra != nil && extra.Load() {
				devs = append(devs, daemon.DeviceInfo{ID: "mock-7", Platform: "mock", Kind: "device", Ready: true})
			}
			return devs
		},
	}
	s := daemon.New(daemon.Config{Name: "lh", Hub: &hubd.Server{}, HubName: "lh", Token: "t", HTTPAddr: ":7433", ReportsDir: t.TempDir(), DeviceConfig: daemontest.DeviceConfig(t, "mock-1", "mock-7")}, deps)
	hs := httptest.NewServer(s.TCPHandler())
	t.Cleanup(hs.Close)
	return s, hs.URL
}

// The CLI never takes a lease on its own: heldLease sends the one on
// file, drops one the hub plainly lost, and otherwise sends none, so the
// hub answers LEASE_REQUIRED naming `maestro-d lease`.
func TestHeldLease_UsesTheFileAndNeverTakesOne(t *testing.T) {
	var listed7 atomic.Bool
	_, url := leaseHubListing(t, &listed7)
	ctx := context.Background()
	o := &daemonOpts{Target: url, Token: "t", JSON: true}
	c := daemon.NewHTTPClient(url, "t", nil)
	wireLeases(c, o)
	if hub, err := isHub(ctx, c, o); err != nil || !hub {
		t.Fatalf("isHub: %v %v", hub, err)
	}
	// No lease on file: none is taken, and the hub refuses the device.
	id, info, err := heldLease(ctx, c, o, "mock-1")
	if err != nil || id != "mock-1" || info == nil || c.LeaseOf("mock-1") != "" {
		t.Fatalf("no lease: %q %+v %v", id, info, err)
	}
	if ls, _ := c.Leases(ctx); len(ls) != 0 {
		t.Fatalf("a lease was taken: %+v", ls)
	}
	_, err = c.Attach(ctx, "mock-1", daemon.AttachConfig{Platform: "mock"})
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodeLeaseRequired || !strings.Contains(de.Message, "maestro-d lease --device mock-1") ||
		!strings.Contains(de.Message, "md.lease()") {
		t.Fatalf("without a lease: %v", err)
	}
	// A lease on file is sent, and reused while the hub lists it.
	res, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1"})
	if err != nil {
		t.Fatal(err)
	}
	recordLease(leaseKey(c, o), res.Lease)
	if _, _, err := heldLease(ctx, c, o, "mock-1"); err != nil || c.LeaseOf("mock-1") != res.Lease.ID {
		t.Fatalf("on file: %v", err)
	}
	if _, err := c.Attach(ctx, "mock-1", daemon.AttachConfig{Platform: "mock"}); err != nil {
		t.Fatalf("with the lease: %v", err)
	}
	// Released behind our back: the lease on file is still sent, the hub
	// answers LEASE_EXPIRED, the entry is dropped, and no new lease is taken.
	if _, err := c.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := heldLease(ctx, c, o, "mock-1"); err != nil || c.LeaseOf("mock-1") != res.Lease.ID {
		t.Fatalf("stale: %v", err)
	}
	if _, err := c.Command(ctx, "mock-1", "tapOn", "x", true); !isCode(err, daemon.CodeLeaseExpired) {
		t.Fatalf("stale lease: %v", err)
	}
	if c.LeaseOf("mock-1") != "" || findLease(leaseKey(c, o), "mock-1") != nil {
		t.Fatal("the expired entry was kept")
	}
	if ls, _ := c.Leases(ctx); len(ls) != 0 {
		t.Fatalf("a lease was taken: %+v", ls)
	}
	// The hub leases only a device it lists.
	if _, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-7"}); !isCode(err, daemon.CodeDeviceNotFound) {
		t.Fatalf("unlisted lease: %v", err)
	}
	// A leased device that drops out of the listing (DEVICE_NOT_FOUND on
	// lookup) keeps its lease on file; a fresh client finds the hub from
	// the lease on file and sends it.
	listed7.Store(true)
	res, err = c.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-7"})
	if err != nil {
		t.Fatal(err)
	}
	listed7.Store(false)
	recordLease(leaseKey(c, o), res.Lease)
	if id, info, err := heldLease(ctx, c, o, "mock-7"); err != nil || id != "mock-7" || info != nil || c.LeaseOf("mock-7") != res.Lease.ID {
		t.Fatalf("unlisted: %q %+v %v", id, info, err)
	}
	c2 := daemon.NewHTTPClient(url, "t", nil)
	wireLeases(c2, o)
	if hub, _ := isHub(ctx, c2, o); !hub || c2.LeaseOf("mock-7") == "" {
		t.Fatal("leases on file make a fresh client send them")
	}
	// The expiry hook drops the entry.
	c2.OnLeaseExpired("mock-7", c2.LeaseOf("mock-7"), "")
	if findLease(leaseKey(c2, o), "mock-7") != nil {
		t.Fatal("hook did not drop the entry")
	}
	if isCode(nil, daemon.CodeUsage) || !isCode(daemon.Errorf(daemon.CodeUsage, "x"), daemon.CodeUsage) {
		t.Fatal("isCode")
	}
}

// A blob upload starts with a HEAD, whose refusal has no body: the hub's
// X-Maestro-Error-Code header still makes it LEASE_REQUIRED or
// LEASE_EXPIRED (not BUSY, the bare 409's code), and an expired lease is
// dropped from leases.json.
func TestUploadBlob_LeaseRefusalsOnTheBodylessHEAD(t *testing.T) {
	_, url := leaseHub(t)
	ctx := context.Background()
	o := &daemonOpts{Target: url, Token: "t", JSON: true}
	c := daemon.NewHTTPClient(url, "t", nil)
	wireLeases(c, o)
	f := filepath.Join(t.TempDir(), "b")
	if err := os.WriteFile(f, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	hex := "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
	if _, err := c.UploadBlob(ctx, "mock-1", hex, f, 5); !isCode(err, daemon.CodeLeaseRequired) {
		t.Fatalf("without a lease: %v", err)
	}
	res, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1"})
	if err != nil {
		t.Fatal(err)
	}
	recordLease(leaseKey(c, o), res.Lease)
	if _, _, err := heldLease(ctx, c, o, "mock-1"); err != nil || c.LeaseOf("mock-1") != res.Lease.ID {
		t.Fatalf("on file: %v", err)
	}
	if _, err := c.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UploadBlob(ctx, "mock-1", hex, f, 5); !isCode(err, daemon.CodeLeaseExpired) {
		t.Fatalf("expired lease: %v", err)
	}
	if c.LeaseOf("mock-1") != "" || findLease(leaseKey(c, o), "mock-1") != nil {
		t.Fatal("the expired entry was kept")
	}
}

func TestLeaseDurations(t *testing.T) {
	for in, want := range map[string]time.Duration{"600": 10 * time.Minute, "8h": 8 * time.Hour, " 90m ": 90 * time.Minute, "1h30m": 90 * time.Minute, "1.5s": 2 * time.Second} {
		if got, err := common.ParseLeaseDuration("ttl", in); err != nil || got != want {
			t.Errorf("%q: %v %v, want %v", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "0", "-5", "soon", "500ms"} {
		if _, err := common.ParseLeaseDuration("ttl", bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	o := &daemonOpts{}
	if err := ttlFlag("").Apply(o, "2h"); err != nil || o.lease.ttl != 7200 {
		t.Fatalf("--ttl 2h: %d %v", o.lease.ttl, err)
	}
	if err := ttlFlag("").Apply(o, "x"); err == nil {
		t.Fatal("--ttl x")
	}
	if secs(0) != "?" || secs(90) != "1m30s" {
		t.Fatal("secs")
	}

}

// leaseHelperEnv makes the test binary a helper process that records
// leases (TestLeaseFile_ConcurrentProcesses).
const leaseHelperEnv = "MAESTRO_D_TEST_LEASE_WRITER"

// Two processes sharing one home record leases at once: the advisory lock
// on leases.json.lock keeps every record.
// A restored emulator renewed while absent comes back without a device. The
// refresh moves its window and keeps its target, aliases and attach settings.
func TestLeaseFile_RefreshWithoutDeviceKeepsTarget(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	hub := "http://lab:7433"
	soon := time.Now().Add(time.Minute).UTC().Format(time.RFC3339)
	later := time.Now().Add(30 * time.Minute).UTC().Format(time.RFC3339)
	writeLeaseRecord(hub, daemon.Lease{ID: "g1", Device: "emulator-5554@lab", ExpiresAt: soon, TTLSec: 60}, "avd:pixel", true)
	rememberAttach(hub, "g1", daemon.AttachConfig{AppID: "real.app"})
	refreshLease(hub, daemon.Lease{ID: "g1", ExpiresAt: later, TTLSec: 1800})
	recs := leasesFor(hub)
	if len(recs) != 1 {
		t.Fatal(recs)
	}
	r := recs[0]
	if r.Device != "emulator-5554@lab" || r.OriginalDevice != "" || r.RequestedDevice != "avd:pixel" || r.Attach == nil || r.Attach.AppID != "real.app" || r.ExpiresAt != later || r.TTLSec != 1800 {
		t.Fatalf("%+v", r)
	}
	// Without a record there is nothing to refresh, and nothing is written.
	refreshLease(hub, daemon.Lease{ID: "g2", ExpiresAt: later})
	if len(leasesFor(hub)) != 1 {
		t.Fatal(leasesFor(hub))
	}
}

func TestLeaseFile_ConcurrentProcesses(t *testing.T) {
	if who := os.Getenv(leaseHelperEnv); who != "" {
		future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
		for i := 0; i < 40; i++ {
			recordLease("http://hub:7433", daemon.Lease{ID: fmt.Sprintf("%s-%d", who, i), Device: fmt.Sprintf("%s-dev%d", who, i), ExpiresAt: future})
		}
		return
	}
	home := t.TempDir()
	t.Setenv(daemon.EnvHome, home)
	var cmds []*exec.Cmd
	for _, who := range []string{"a", "b", "c"} {
		cmd := exec.Command(os.Args[0], "-test.run=^TestLeaseFile_ConcurrentProcesses$")
		cmd.Env = append(os.Environ(), leaseHelperEnv+"="+who, daemon.EnvHome+"="+home)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		cmds = append(cmds, cmd)
	}
	for _, cmd := range cmds {
		if err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
	}
	if got := len(leasesFor("http://hub:7433")); got != 120 {
		t.Fatalf("records kept: %d of 120", got)
	}
}

func TestMockDeviceMetadata(t *testing.T) {
	t.Setenv(envMockDevices, "mock-1,mock-2")
	t.Setenv("MAESTRO_D_MOCK_DEVICE_PROPS", `{"mock-1":{"name":"Tablet","platform":"ios","kind":"simulator","model":"iPad16,3","osVersion":"26.3","id":"impostor"},"private":{"platform":"ios"}}`)
	devices := mockDevices()
	d := devices[0]
	if len(devices) != 2 || d.ID != "mock-1" || d.Platform != "ios" || d.Model != "iPad16,3" || d.Name != "Tablet" || d.Kind != "simulator" || d.OSVersion != "26.3" {
		t.Fatal(devices)
	}
	if plain := daemonListDevices("mock"); len(plain) != 1 || plain[0].ID != "mock-2" {
		t.Fatal(plain)
	}
	cfg := attachToRunConfig("mock-1", daemon.AttachConfig{Platform: "ios"})
	if cfg.Platform != "mock" || isMockDevice("impostor") || isMockDevice("private") {
		t.Fatal(cfg)
	}
	t.Setenv("MAESTRO_D_MOCK_DEVICE_PROPS", "{malformed")
	if m := mockDevices(); len(m) != 2 || m[0].Platform != "mock" || m[0].Name != "mock-1" {
		t.Fatal(m)
	}
}

// A mock's Address and Prep props reach a hub that prepares devices through
// Deps.MockProps; a device that is not a listed mock has none.
func TestMockDeviceAddressAndPrepProps(t *testing.T) {
	t.Setenv(envMockDevices, "mock-1,mock-2")
	t.Setenv("MAESTRO_D_MOCK_DEVICE_PROPS", `{"mock-1":{"platform":"android","address":"10.10.5.10",`+
		`"prep":{"state":"failed","step":"webdriveragent","reason":"developer profile not trusted"},"restart":"unsure"}}`)
	if daemonDeps().MockProps == nil {
		t.Fatal("no MockProps dep")
	}
	p, ok := daemonMockProps("mock-1")
	if !ok || p.Address != "10.10.5.10" || p.Prep == nil || p.Prep.State != "failed" || p.Prep.Step != "webdriveragent" ||
		p.Prep.Reason != "developer profile not trusted" || p.Restart != "unsure" {
		t.Fatalf("mock-1: %+v %t", p, ok)
	}
	if p, ok := daemonMockProps("mock-2"); !ok || p.Address != "" || p.Prep != nil || p.Restart != "" {
		t.Fatalf("mock-2: %+v %t", p, ok)
	}
	if _, ok := daemonMockProps("R5CT"); ok {
		t.Fatal("a phone is not a mock")
	}
	if d := mockDevices()[0]; d.Platform != "android" || d.Prep != nil || d.Address != nil {
		t.Fatalf("the listing itself carries no hub fields: %+v", d)
	}
}

// An attach starts screen capture; the hub's maintenance session, which
// only reads WebDriverAgent's /status, does not.
func TestAttachScreenCaptureExceptMaintenance(t *testing.T) {
	if rc := attachToRunConfig("UDID-1", daemon.AttachConfig{Platform: "ios"}); !rc.ScreenCapture {
		t.Fatal("an attach without screen capture")
	}
	if rc := attachToRunConfig("UDID-1", daemon.AttachConfig{Platform: "ios", Maintenance: true}); rc.ScreenCapture {
		t.Fatal("a maintenance session with screen capture")
	}
}

// device stop --orphans sweeps a crashed hub's registry. A device the hub's
// lease journal still covers stays booted, on record for its next start.
func TestE2E_StopOrphansAfterHubCrash(t *testing.T) {
	e := newE2E(t)
	t.Setenv(daemon.EnvHome, e.home)
	dir := daemon.HubRunDir()
	if err := daemon.WriteInfo(&daemon.Info{Name: "hub", PID: 999999, RunDir: dir}); err != nil {
		t.Fatal(err)
	}
	devices := `[{"id":"mock-free","platform":"mock","bootedBy":"daemon","attached":false},` +
		`{"id":"mock-leased","platform":"mock","bootedBy":"daemon","attached":false}]`
	if err := os.WriteFile(filepath.Join(dir, "devices.json"), []byte(devices), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	journal := fmt.Sprintf(`{"version":2,"leases":[{"id":"g1","device":"mock-leased","state":"active","expiresAt":%q}]}`, future)
	if err := os.WriteFile(daemon.HubLeasesPath(), []byte(journal), 0o600); err != nil {
		t.Fatal(err)
	}
	r := e.run("device", "stop", "--orphans", "--json")
	var out struct {
		OK      bool     `json:"ok"`
		Stopped []string `json:"stopped"`
	}
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &out) != nil || !out.OK || !slices.Equal(out.Stopped, []string{"mock-free"}) {
		t.Fatalf("%+v", r)
	}
	data, err := os.ReadFile(filepath.Join(dir, "devices.json"))
	if err != nil || !strings.Contains(string(data), "mock-leased") || strings.Contains(string(data), "mock-free") {
		t.Fatalf("hub registry: %v %s", err, data)
	}
}

// meshEntry is a fake entry node of a cluster mesh behind a node's front
// door: its GET /v1/hub names it scratch with the peers alpha and bravo,
// it lists a device on each, and it answers a lease or a reservation as
// the entry's router does, refusing a device or a selector on a node the
// mesh does not hold. It records every request with its body.
type meshEntry struct {
	url, pin string
	mu       sync.Mutex
	seen     []nodeRequest
	// forwards is whether the leases it holds were granted with
	// portForward.
	forwards bool
}

func newMeshEntry(t *testing.T) *meshEntry {
	t.Helper()
	e := &meshEntry{}
	members := []string{"scratch", "alpha", "bravo"}
	known := func(id string) bool {
		_, node, _ := strings.Cut(id, "@")
		return slices.Contains(members, node)
	}
	reply := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		e.mu.Lock()
		e.seen = append(e.seen, nodeRequest{r.Method, r.URL.Path, r.Header.Clone(), body})
		e.mu.Unlock()
		path := strings.TrimPrefix(r.URL.Path, nodePrefix)
		ok := daemon.Envelope{OK: true}
		switch {
		case r.Method == http.MethodGet && path == "/status":
			reply(w, daemon.StatusResult{Envelope: ok, Daemon: daemon.Info{Name: "scratch", Hub: "scratch"}})
		case r.Method == http.MethodGet && path == "/hub":
			reply(w, daemon.HubStatusResult{Envelope: ok, Hub: daemon.HubStatus{Name: "scratch",
				Peers: []daemon.HubPeer{{Name: "alpha", State: "linked"}, {Name: "bravo", State: "down"}}}})
		case r.Method == http.MethodGet && path == "/devices":
			var list []daemon.DeviceInfo
			for _, m := range members {
				list = append(list, daemon.DeviceInfo{ID: "mock-1@" + m, Platform: "android", Kind: "device", Ready: true})
			}
			reply(w, daemon.DevicesResult{Envelope: ok, Devices: list})
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/devices/") && strings.HasSuffix(path, "/forwards"):
			if !e.forwards {
				daemon.WriteError(w, daemon.Errorf(daemon.CodeCapabilityUnavailable, "lease was granted without port forwarding"))
				return
			}
			reply(w, daemon.ForwardsResult{Envelope: ok})
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/leases/"):
			id := strings.TrimPrefix(path, "/leases/")
			reply(w, daemon.LeaseResult{Envelope: ok, Lease: daemon.Lease{ID: id, Device: strings.TrimPrefix(id, "L-"), Holder: "key:1",
				ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}})
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/devices/"):
			id := strings.TrimPrefix(path, "/devices/")
			if _, node, _ := strings.Cut(id, "@"); !known(id) {
				daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "no hub named %s in the mesh", node))
				return
			}
			reply(w, daemon.DeviceResult{Envelope: ok, Device: daemon.DeviceInfo{ID: id, Platform: "android", Kind: "device", Ready: true}})
		case r.Method == http.MethodPost && (path == "/leases" || path == "/reservations"):
			var req daemon.LeaseRequest
			_ = json.Unmarshal(body, &req)
			device := req.Device
			if req.Select != nil {
				if req.Select.Hub != "" && !slices.Contains(members, req.Select.Hub) {
					daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "no device in the mesh matches the selector %s", req.Select.String()))
					return
				}
				hub := req.Select.Hub
				if hub == "" {
					hub = "scratch"
				}
				device = "mock-1@" + hub
			} else if _, node, _ := strings.Cut(device, "@"); !known(device) {
				daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "no hub named %s in the mesh", node))
				return
			}
			reply(w, daemon.LeaseResult{Envelope: ok, Lease: daemon.Lease{ID: "L-" + device, Device: device, Holder: "key:1",
				ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)},
				Device: &daemon.DeviceInfo{ID: device, Platform: "android", Kind: "device", Ready: true, Attached: true}})
		default:
			daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "unexpected %s %s", r.Method, r.URL.Path))
		}
	}))
	t.Cleanup(hs.Close)
	e.url = hs.URL
	e.pin = tlspin.Of(hs.Certificate().RawSubjectPublicKeyInfo)
	return e
}

func (e *meshEntry) requests() []nodeRequest {
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.Clone(e.seen)
}

func (e *meshEntry) reset() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.seen = nil
}

// sent is the body of the last request with that method and path, and
// whether there was one.
func (e *meshEntry) sent(method, path string) ([]byte, bool) {
	reqs := e.requests()
	for i := len(reqs) - 1; i >= 0; i-- {
		if reqs[i].method == method && reqs[i].path == nodePrefix+path {
			return reqs[i].body, true
		}
	}
	return nil, false
}

// meshBrand is masonBrand with a --target hook whose target "scratch" is
// e, and "scratch/<node>" e confined to <node>, as mason's resolver
// spells it.
func meshBrand(e *meshEntry) Brand {
	b := masonBrand
	b.Remote = &RemoteTarget{Resolve: func(spelled, keyFile, pin string) (*common.Target, error) {
		name, node, _ := strings.Cut(spelled, "/")
		if name != "scratch" {
			return nil, daemon.Errorf(daemon.CodeUsage, "no target %q; the targets are scratch", name)
		}
		return &common.Target{Name: spelled, Node: node, URL: e.url, Prefix: nodePrefix, Token: "entry-key", Pin: e.pin}, nil
	}}
	return b
}

// selectorOf is the select object of a lease or reservation body.
func selectorOf(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var req map[string]any
	if err := json.Unmarshal(body, &req); err != nil {
		t.Fatalf("body %q: %v", body, err)
	}
	sel, _ := req["select"].(map[string]any)
	return sel
}

// --target <name>/<node> confines a lease or reservation by selector to
// the node (select.hub), accepts a --hub naming the same node, and refuses
// one naming another before any request.
func TestTargetNode_SelectorHub(t *testing.T) {
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	e := newMeshEntry(t)
	app := NewApp(meshBrand(e))
	// NewApp sets the process's brand: put maestro-d's back for the tests after.
	t.Cleanup(func() { NewApp(MaestroD) })
	for _, c := range []struct {
		args []string
		path string
	}{
		{[]string{"lease", "--target", "scratch/alpha", "--platform", "android"}, "/leases"},
		{[]string{"lease", "--target", "scratch/alpha", "--platform", "android", "--hub", "alpha"}, "/leases"},
		{[]string{"reserve", "--target", "scratch/alpha", "--platform", "android", "--start-at", "2h"}, "/reservations"},
		{[]string{"reserve", "--target", "scratch/alpha", "--platform", "android", "--start-at", "2h", "--hub", "alpha"}, "/reservations"},
	} {
		e.reset()
		if _, _, code := runApp(t, app, c.args...); code != 0 {
			t.Fatalf("%v: exit %d", c.args, code)
		}
		body, ok := e.sent(http.MethodPost, c.path)
		if sel := selectorOf(t, body); !ok || sel["hub"] != "alpha" || sel["platform"] != "android" {
			t.Errorf("%v: select %v", c.args, sel)
		}
	}
	for _, args := range [][]string{
		{"lease", "--target", "scratch/alpha", "--platform", "android", "--hub", "bravo"},
		{"reserve", "--target", "scratch/alpha", "--platform", "android", "--start-at", "2h", "--hub", "bravo"},
	} {
		e.reset()
		_, errOut, code := runApp(t, app, args...)
		if code != 2 || !strings.Contains(errOut, "--hub bravo and --target scratch/alpha name different nodes") || len(e.requests()) != 0 {
			t.Errorf("%v: exit %d %q, %d requests", args, code, errOut, len(e.requests()))
		}
	}
	// The whole mesh: no select.hub.
	e.reset()
	if _, _, code := runApp(t, app, "lease", "--target", "scratch", "--platform", "android"); code != 0 {
		t.Fatalf("lease --target scratch: exit %d", code)
	}
	body, _ := e.sent(http.MethodPost, "/leases")
	if sel := selectorOf(t, body); sel == nil || sel["hub"] != nil {
		t.Errorf("--target scratch: select %v", sel)
	}
	// By device: the id is qualified with the node, and one with its own
	// @ is left as is.
	for _, c := range []struct{ device, want string }{{"mock-1", "mock-1@alpha"}, {"mock-1@bravo", "mock-1@bravo"}} {
		t.Setenv("MASON_DAEMON_HOME", t.TempDir())
		e.reset()
		if _, _, code := runApp(t, app, "lease", "--target", "scratch/alpha", "--device", c.device); code != 0 {
			t.Fatalf("lease --device %s: exit %d", c.device, code)
		}
		body, _ := e.sent(http.MethodPost, "/leases")
		var req daemon.LeaseRequest
		if err := json.Unmarshal(body, &req); err != nil || req.Device != c.want || req.Select != nil {
			t.Errorf("lease --device %s sent %s", c.device, body)
		}
	}
}

// A node the entry's mesh does not hold is DEVICE_NOT_FOUND on every
// command: a listing asks GET /v1/hub and lists nothing, a lease by device
// or by selector carries the node, and the entry's refusal is printed.
func TestTargetNode_UnknownNode(t *testing.T) {
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	e := newMeshEntry(t)
	app := NewApp(meshBrand(e))
	// NewApp sets the process's brand: put maestro-d's back for the tests after.
	t.Cleanup(func() { NewApp(MaestroD) })
	for _, args := range [][]string{{"devices", "--target", "scratch/nowhere"}, {"devices", "--target", "scratch/nowhere", "--json"}} {
		e.reset()
		out, errOut, code := runApp(t, app, args...)
		if code != 4 || !strings.Contains(out+errOut, "no hub named nowhere in the mesh") || !strings.Contains(out+errOut, "DEVICE_NOT_FOUND") && slices.Contains(args, "--json") {
			t.Errorf("%v: exit %d %q %q", args, code, out, errOut)
		}
		if _, asked := e.sent(http.MethodGet, "/hub"); !asked {
			t.Errorf("%v: GET /v1/hub was not asked", args)
		}
		if _, listed := e.sent(http.MethodGet, "/devices"); listed {
			t.Errorf("%v: the devices were listed", args)
		}
	}
	for _, c := range []struct{ node, want, not string }{
		{"bravo", "mock-1@bravo", "mock-1@alpha"},
		{"scratch", "mock-1@scratch", "mock-1@bravo"},
	} {
		e.reset()
		out, _, code := runApp(t, app, "devices", "--target", "scratch/"+c.node)
		if code != 0 || !strings.Contains(out, c.want) || strings.Contains(out, c.not) {
			t.Errorf("devices --target scratch/%s: exit %d %q", c.node, code, out)
		}
	}
	e.reset()
	_, errOut, code := runApp(t, app, "lease", "--target", "scratch/nowhere", "--device", "mock-1")
	body, _ := e.sent(http.MethodPost, "/leases")
	var req daemon.LeaseRequest
	_ = json.Unmarshal(body, &req)
	if code != 4 || !strings.Contains(errOut, "no hub named nowhere in the mesh") || req.Device != "mock-1@nowhere" {
		t.Errorf("lease --device: exit %d %q, sent %s", code, errOut, body)
	}
	e.reset()
	_, errOut, code = runApp(t, app, "lease", "--target", "scratch/nowhere", "--platform", "android")
	body, _ = e.sent(http.MethodPost, "/leases")
	if sel := selectorOf(t, body); code != 4 || !strings.Contains(errOut, "no device in the mesh matches the selector") || sel["hub"] != "nowhere" {
		t.Errorf("lease --platform: exit %d %q, select %v", code, errOut, sel)
	}
}

// leaseMaster is an httptest Mason master for a browser lease: it holds a
// selector lease's POST for hold, or, with none, until the CLI asks its waits
// route again after the last of reasons, and answers GET leases/waits/<id> with the next
// reason ("" none yet, "503" a restarting engine, "404" no waiter at that
// moment), unless noWaits, when
// that route is a daemon's "no route" (or notFound: the master's 404).
type leaseMaster struct {
	url, pin string
	hold     time.Duration
	reasons  []string
	noWaits  bool
	notFound bool
	// drop cuts the connection of the first POST leases.
	drop bool

	mu      sync.Mutex
	posts   []nodeRequest
	waits   []string
	served  int
	dropped bool
}

func newLeaseMaster(t *testing.T, m *leaseMaster) *leaseMaster {
	t.Helper()
	reply := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		path := strings.TrimPrefix(r.URL.Path, nodePrefix)
		ok := daemon.Envelope{OK: true}
		switch {
		case r.Method == http.MethodGet && path == "/status":
			reply(w, daemon.StatusResult{Envelope: ok, Daemon: daemon.Info{Name: "scratch", Hub: "scratch"}})
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/devices/"):
			id := strings.TrimPrefix(path, "/devices/")
			reply(w, daemon.DeviceResult{Envelope: ok, Device: daemon.DeviceInfo{ID: id, Platform: "web", Kind: "browser", Ready: true}})
		case r.Method == http.MethodGet && strings.HasPrefix(path, "/leases/waits/"):
			m.mu.Lock()
			m.waits = append(m.waits, strings.TrimPrefix(path, "/leases/waits/"))
			reason := ""
			if m.served < len(m.reasons) {
				reason = m.reasons[m.served]
			}
			m.served++
			m.mu.Unlock()
			switch {
			case m.noWaits:
				daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "%s", daemon.NoRouteMessage(r.Method, "/v1"+path)))
			case m.notFound:
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"ok":false,"error":{"code":"NOT_FOUND","message":"No browser lease of yours waits under that request id"}}`)
			case reason == "503":
				w.WriteHeader(http.StatusServiceUnavailable)
			case reason == "404":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"ok":false,"error":{"code":"NOT_FOUND","message":"No browser lease of yours waits under that request id"}}`)
			default:
				reply(w, map[string]any{"ok": true, "wait": map[string]any{"set": "gpu", "reason": reason, "pool": "do-browsers",
					"waitedSec": 5, "deadline": time.Now().Add(time.Minute).UTC().Format(time.RFC3339)}})
			}
		case r.Method == http.MethodPost && path == "/leases":
			m.mu.Lock()
			m.posts = append(m.posts, nodeRequest{r.Method, r.URL.Path, r.Header.Clone(), body})
			drop := m.drop && !m.dropped
			m.dropped = m.dropped || drop
			m.mu.Unlock()
			if drop {
				conn, _, err := w.(http.Hijacker).Hijack()
				if err == nil {
					conn.Close()
				}
				return
			}
			var req daemon.LeaseRequest
			_ = json.Unmarshal(body, &req)
			if req.Select != nil {
				end := time.Now().Add(m.hold)
				// With no hold the lease lands at the poll after the last
				// reason, by when the CLI has printed it.
				polls := len(m.reasons)
				if m.hold == 0 && polls > 0 {
					polls++
				}
				for time.Now().Before(end) || m.servedCount() < polls {
					if time.Since(end) > 10*time.Second {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
			device := req.Device
			if device == "" {
				device = "browser-gpu-1@m-1"
			}
			reply(w, daemon.LeaseResult{Envelope: ok, Lease: daemon.Lease{ID: "L-1", Device: device, Holder: "key:1",
				ExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)},
				Device: &daemon.DeviceInfo{ID: device, Platform: "web", Kind: "browser", Ready: true, Attached: true}})
		default:
			daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "unexpected %s %s", r.Method, r.URL.Path))
		}
	}))
	t.Cleanup(hs.Close)
	m.url = hs.URL
	m.pin = tlspin.Of(hs.Certificate().RawSubjectPublicKeyInfo)
	return m
}

func (m *leaseMaster) servedCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.served
}

// sent is every POST leases body and its X-Maestro-Request-Id, and every
// id the waits route was asked for.
func (m *leaseMaster) sent() (bodies [][]byte, ids, waits []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.posts {
		bodies = append(bodies, p.body)
		ids = append(ids, p.header.Get(daemon.HeaderRequestID))
	}
	return bodies, ids, slices.Clone(m.waits)
}

// leaseMasterApp is mason with --target scratch at m.
func leaseMasterApp(t *testing.T, m *leaseMaster) func(args ...string) (string, string, int) {
	t.Helper()
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	app := NewApp(meshBrand(&meshEntry{url: m.url, pin: m.pin}))
	// NewApp sets the process's brand: put maestro-d's back for the tests after.
	t.Cleanup(func() { NewApp(MaestroD) })
	return func(args ...string) (string, string, int) {
		return runApp(t, app, append([]string{"lease", "--target", "scratch"}, args...)...)
	}
}

func fastLeaseWaitPoll(t *testing.T, d time.Duration) {
	t.Helper()
	old := leaseWaitPoll
	leaseWaitPoll = d
	t.Cleanup(func() { leaseWaitPoll = old })
}

// A master that holds the lease 6 s is asked what it waits on at 5 s,
// under the lease's own request id, and the CLI prints the reason; the
// lease then lands. --wait 15m is sent as select.waitSec 900.
func TestLeaseWait_MasterHoldsTheLease(t *testing.T) {
	m := newLeaseMaster(t, &leaseMaster{hold: 6 * time.Second, reasons: []string{"Starting 1 do-browsers machine"}})
	lease := leaseMasterApp(t, m)
	out, errOut, code := lease("--feature", "gpu", "--wait", "15m")
	if code != 0 || !strings.Contains(out, "browser-gpu-1@m-1 leased") {
		t.Fatalf("exit %d %q %q", code, out, errOut)
	}
	if strings.Count(errOut, "Waiting: ") != 1 || !strings.Contains(errOut, "Waiting: Starting 1 do-browsers machine\n") {
		t.Errorf("stderr %q", errOut)
	}
	bodies, ids, waits := m.sent()
	if len(bodies) != 1 || ids[0] == "" || len(waits) != 1 || waits[0] != ids[0] {
		t.Fatalf("posts %d ids %v waits %v", len(bodies), ids, waits)
	}
	if sel := selectorOf(t, bodies[0]); sel["waitSec"] != float64(900) || sel["platform"] != "web" {
		t.Errorf("select %v", sel)
	}
}

// A reason is printed once, when it changes; a poll with no reason yet,
// and one the restarting engine answers 503, print nothing and the polls
// go on.
func TestLeaseWait_PrintsEachNewReason(t *testing.T) {
	fastLeaseWaitPoll(t, 20*time.Millisecond)
	m := newLeaseMaster(t, &leaseMaster{reasons: []string{"", "503", "Starting 1 pve-browsers machine",
		"Starting 1 pve-browsers machine", "Waiting for a pve-browsers machine to start"}})
	lease := leaseMasterApp(t, m)
	_, errOut, code := lease("--platform", "web", "--json")
	want := "Waiting: Starting 1 pve-browsers machine\nWaiting: Waiting for a pve-browsers machine to start\n"
	if code != 0 || !strings.Contains(errOut, want) || strings.Count(errOut, "Waiting: ") != 2 {
		t.Errorf("exit %d, stderr %q", code, errOut)
	}
}

// --wait sends select.waitSec in seconds, 0 included; without --wait the
// body has no waitSec key, so the master applies its default.
func TestLeaseWait_SendsWaitSecOnlyWhenGiven(t *testing.T) {
	m := newLeaseMaster(t, &leaseMaster{})
	lease := leaseMasterApp(t, m)
	for _, c := range []struct {
		wait string
		want string
	}{{"0", `"waitSec":0`}, {"0s", `"waitSec":0`}, {"90", `"waitSec":90`}, {"1m30s", `"waitSec":90`}, {"30m", `"waitSec":1800`}, {"", ""}} {
		args := []string{"--feature", "gpu"}
		if c.wait != "" {
			args = append(args, "--wait", c.wait)
		}
		if _, _, code := lease(args...); code != 0 {
			t.Fatalf("--wait %q: exit %d", c.wait, code)
		}
		bodies, _, _ := m.sent()
		body := string(bodies[len(bodies)-1])
		if c.want == "" && strings.Contains(body, "waitSec") || c.want != "" && !strings.Contains(body, c.want) {
			t.Errorf("--wait %q sent %s", c.wait, body)
		}
	}
}

// --wait out of range, not a duration, or with --device is USAGE, before
// any lease request.
func TestLeaseWait_Refusals(t *testing.T) {
	m := newLeaseMaster(t, &leaseMaster{})
	lease := leaseMasterApp(t, m)
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"--feature", "gpu", "--wait", "31m"}, `--wait "31m": from 0 to 30m`},
		{[]string{"--feature", "gpu", "--wait", "1801"}, `--wait "1801": from 0 to 30m`},
		// A count that would wrap a duration to under a second.
		{[]string{"--feature", "gpu", "--wait", "18446744074"}, `--wait "18446744074": from 0 to 30m`},
		{[]string{"--feature", "gpu", "--wait=-1"}, `--wait "-1": from 0 to 30m`},
		{[]string{"--feature", "gpu", "--wait=-1s"}, `--wait "-1s": from 0 to 30m`},
		{[]string{"--feature", "gpu", "--wait", "soon"}, `--wait "soon": want a duration (90s, 10m) or seconds`},
		{[]string{"--device", "browser-gpu-1@m-1", "--wait", "1m"}, "--wait applies to a selector lease"},
		{[]string{"--device", "browser-gpu-1@m-1", "--wait", "0"}, "--wait applies to a selector lease"},
		{[]string{"--wait", "1m"}, "give --device ID, or a selector"},
	} {
		_, errOut, code := lease(c.args...)
		if code != 2 || !strings.Contains(errOut, c.want) {
			t.Errorf("%v: exit %d %q", c.args, code, errOut)
		}
	}
	if bodies, _, _ := m.sent(); len(bodies) != 0 {
		t.Errorf("%d lease requests were sent", len(bodies))
	}
}

// A lease by device goes under a request id too, and never asks the
// waits route.
func TestLeaseWait_DeviceLeaseHasAnIDAndNoPolls(t *testing.T) {
	fastLeaseWaitPoll(t, 10*time.Millisecond)
	m := newLeaseMaster(t, &leaseMaster{})
	lease := leaseMasterApp(t, m)
	if _, errOut, code := lease("--device", "browser-gpu-1@m-1"); code != 0 {
		t.Fatalf("exit %d %q", code, errOut)
	}
	bodies, ids, waits := m.sent()
	if len(bodies) != 1 || ids[0] == "" || len(waits) != 0 || strings.Contains(string(bodies[0]), "waitSec") {
		t.Errorf("bodies %q ids %v waits %v", bodies, ids, waits)
	}
}

// A connection dropped while the master holds the lease is sent again
// under the same request id, which the waits route is asked for too.
func TestLeaseWait_DroppedConnectionKeepsTheID(t *testing.T) {
	fastLeaseWaitPoll(t, 100*time.Millisecond)
	m := newLeaseMaster(t, &leaseMaster{drop: true, hold: 700 * time.Millisecond, reasons: []string{"Starting 1 do-browsers machine"}})
	lease := leaseMasterApp(t, m)
	out, errOut, code := lease("--feature", "gpu", "--wait", "5m")
	if code != 0 || !strings.Contains(out, "leased") || !strings.Contains(errOut, "Waiting: Starting 1 do-browsers machine") {
		t.Fatalf("exit %d %q %q", code, out, errOut)
	}
	bodies, ids, waits := m.sent()
	if len(bodies) != 2 || ids[0] == "" || ids[0] != ids[1] || !bytes.Equal(bodies[0], bodies[1]) {
		t.Fatalf("ids %v bodies %q", ids, bodies)
	}
	for _, w := range waits {
		if w != ids[0] {
			t.Errorf("waits asked for %q, the lease went as %q", w, ids[0])
		}
	}
	// Two leases take two ids.
	if _, _, code := lease("--feature", "gpu"); code != 0 {
		t.Fatalf("second lease: exit %d", code)
	}
	if _, ids, _ := m.sent(); len(ids) != 3 || ids[2] == ids[0] {
		t.Errorf("ids %v", ids)
	}
}

// A target that is not a master answers the waits route "no route": the
// CLI asks once, prints nothing, and the lease still lands.
func TestLeaseWait_StopsWithoutTheWaitsRoute(t *testing.T) {
	fastLeaseWaitPoll(t, 20*time.Millisecond)
	m := newLeaseMaster(t, &leaseMaster{noWaits: true, hold: 400 * time.Millisecond})
	lease := leaseMasterApp(t, m)
	out, errOut, code := lease("--feature", "gpu")
	_, _, waits := m.sent()
	if code != 0 || !strings.Contains(out, "leased") || strings.Contains(errOut, "Waiting") || len(waits) != 1 {
		t.Errorf("exit %d %q %q, %d waits reads", code, out, errOut, len(waits))
	}
}

// A NOT_FOUND before any reason is the master's first try still running,
// with no waiter yet: the polls go on, printing nothing, until the lease
// answers.
func TestLeaseWait_NotFoundBeforeAReasonKeepsAsking(t *testing.T) {
	fastLeaseWaitPoll(t, 20*time.Millisecond)
	m := newLeaseMaster(t, &leaseMaster{notFound: true, hold: 400 * time.Millisecond})
	lease := leaseMasterApp(t, m)
	out, errOut, code := lease("--feature", "gpu")
	_, _, waits := m.sent()
	if code != 0 || !strings.Contains(out, "leased") || strings.Contains(errOut, "Waiting") || len(waits) < 3 {
		t.Errorf("exit %d %q %q, %d waits reads", code, out, errOut, len(waits))
	}
}

// A NOT_FOUND after a reason (a retry under the same id that has not
// reached its new wait yet) does not stop the polls while the lease is
// open: a later reason is printed too.
func TestLeaseWait_NotFoundAfterAReasonKeepsAsking(t *testing.T) {
	fastLeaseWaitPoll(t, 20*time.Millisecond)
	m := newLeaseMaster(t, &leaseMaster{reasons: []string{"Starting 1 do-browsers machine", "404", "404",
		"Waiting for a do-browsers machine to start"}})
	lease := leaseMasterApp(t, m)
	out, errOut, code := lease("--feature", "gpu", "--wait", "5m")
	want := "Waiting: Starting 1 do-browsers machine\nWaiting: Waiting for a do-browsers machine to start\n"
	if code != 0 || !strings.Contains(out, "leased") || !strings.Contains(errOut, want) {
		t.Errorf("exit %d %q, stderr %q", code, out, errOut)
	}
}

// lease --help describes --wait; reserve takes no --wait.
func TestLeaseWait_Help(t *testing.T) {
	t.Cleanup(func() { NewApp(MaestroD) })
	for _, b := range []Brand{MaestroD, masonBrand} {
		help := appHelp(t, b, "lease")
		for _, want := range []string{"--wait", "from 0 (do not wait) to 30m", `printing "Waiting: <reason>" on stderr`, "--wait applies only to a selector lease"} {
			if !strings.Contains(help, want) {
				t.Errorf("%s lease --help lacks %q", b.Name, want)
			}
		}
		if help := appHelp(t, b, "reserve"); strings.Contains(help, "--wait") {
			t.Errorf("%s reserve --help names --wait", b.Name)
		}
	}
}

// The selector's IsZero and String ignore WaitSec.
func TestLeaseSelector_WaitSecIsNotAChoice(t *testing.T) {
	zero := 0
	sel := daemon.LeaseSelector{WaitSec: &zero}
	if !sel.IsZero() || sel.String() != "{}" {
		t.Errorf("IsZero %v String %q", sel.IsZero(), sel.String())
	}
}
