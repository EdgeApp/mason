package hubweb

// review_findings_test.go: one test per finding of P1's code review in this
// package, each named for its finding. The file uses only identifiers and
// helpers that also exist before the push state was made explicit, so it
// can run against that code to show which findings it fixes.

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"net"
	"net/http/httptest"
	"net/netip"
	"path"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// findingWatchdog bounds every wait in these tests: it only turns a hang
// into a failure, and nothing is asserted on how long a wait took.
const findingWatchdog = 10 * time.Second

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

// findingClock is a test clock only the test moves.
type findingClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFindingClock() *findingClock {
	return &findingClock{now: time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)}
}

func (c *findingClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *findingClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// indexedScans is a source whose every scan announces its index on started
// and blocks on that scan's own release channel. The index is in the
// inventory and the snapshot, so every result is a new frame.
type indexedScans struct {
	started chan int
	release []chan struct{}
	scans   atomic.Int32
	// inFlight counts the scans running now; most is the highest it reached.
	inFlight, most atomic.Int32
}

func newIndexedScans(n int) *indexedScans {
	s := &indexedScans{started: make(chan int)}
	for range n + 1 {
		s.release = append(s.release, make(chan struct{}))
	}
	return s
}

func (s *indexedScans) source() source {
	return source{
		scan: func(ctx context.Context) inventory {
			n := int(s.scans.Add(1))
			for running := s.inFlight.Add(1); ; {
				most := s.most.Load()
				if running <= most || s.most.CompareAndSwap(most, running) {
					break
				}
			}
			defer s.inFlight.Add(-1)
			select {
			case s.started <- n:
			case <-ctx.Done():
				return inventory{}
			}
			select {
			case <-s.release[n]:
			case <-ctx.Done():
			}
			return inventory{machines: map[string]string{"scan": strconv.Itoa(n)}}
		},
		project: func(inv inventory) Snapshot { return Snapshot{Hub: inv.machines["scan"]} },
	}
}

// frame reads the next snapshot a browser is sent and returns the index of
// the scan it came from.
func frame(t *testing.T, client chan []byte) int {
	t.Helper()
	var s Snapshot
	if err := json.Unmarshal(awaitReceive(t, "a frame", client), &s); err != nil {
		t.Fatal(err)
	}
	n, err := strconv.Atoi(s.Hub)
	if err != nil {
		t.Fatalf("frame from no scan: %+v", s)
	}
	return n
}

// 1.harness-review.5: a burst of polls and device events while a scan runs,
// or within the gap after one started, is answered by one more scan, not
// one each. The gap is an hour and the clock only moves when the test moves
// it, so no gap timer ever needs to fire.
func TestReviewFinding1HR5_PushesCoalesce(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	events := make(chan daemon.Event)
	ticks := make(chan time.Time)
	clock := newFindingClock()
	scans := newIndexedScans(4)
	f := newFeed(scans.source())
	f.gap = time.Hour
	go f.run(ctx, events, ticks, clock.Now)
	defer func() { cancel(); <-f.done }()

	client := make(chan []byte, 1)
	f.add <- client
	if n := awaitReceive(t, "the first browser's scan", scans.started); n != 1 {
		t.Fatalf("scan %d started first", n)
	}
	for i := 0; i < 3; i++ {
		events <- daemon.Event{Type: "device.booted"}
		ticks <- clock.Now()
	}
	clock.Advance(2 * time.Hour)
	close(scans.release[1])
	if n := frame(t, client); n != 1 {
		t.Fatalf("frame %d, want 1", n)
	}
	// The burst during the first scan is answered by one scan, at once,
	// because its gap has passed.
	if n := awaitReceive(t, "the burst's scan", scans.started); n != 2 {
		t.Fatalf("scan %d, want 2", n)
	}
	close(scans.release[2])
	if n := frame(t, client); n != 2 {
		t.Fatalf("frame %d, want 2", n)
	}
	// The loop answers a new browser from its snapshot, so once this add
	// is answered it has finished with result 2.
	second := make(chan []byte, 1)
	f.add <- second
	if n := frame(t, second); n != 2 {
		t.Fatalf("second browser frame %d, want 2", n)
	}
	if n := scans.scans.Load(); n != 2 {
		t.Fatalf("%d scans for one burst, want 2", n)
	}

	// A later burst scans at once, and the rest of it once more afterwards.
	clock.Advance(2 * time.Hour)
	events <- daemon.Event{Type: "device.stopped"}
	if n := awaitReceive(t, "the later burst's scan", scans.started); n != 3 {
		t.Fatalf("scan %d, want 3", n)
	}
	events <- daemon.Event{Type: "device.stopped"}
	events <- daemon.Event{Type: "device.stopped"}
	clock.Advance(2 * time.Hour)
	close(scans.release[3])
	if n := frame(t, client); n != 3 {
		t.Fatalf("frame %d, want 3", n)
	}
	if n := awaitReceive(t, "the rest of the burst's scan", scans.started); n != 4 {
		t.Fatalf("scan %d, want 4", n)
	}
	close(scans.release[4])
	if n := frame(t, client); n != 4 {
		t.Fatalf("frame %d, want 4", n)
	}
	third := make(chan []byte, 1)
	f.add <- third
	if n := frame(t, third); n != 4 {
		t.Fatalf("third browser frame %d, want 4", n)
	}
	if n := scans.scans.Load(); n != 4 {
		t.Fatalf("%d scans after a second burst, want 4", n)
	}
}

// 5.harness-review.5: when the last browser leaves while the feed waits out
// the gap, the next browser still gets its snapshot at once.
func TestReviewFinding5HR5_NextBrowserGetsASnapshotAtOnce(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	events := make(chan daemon.Event)
	ticks := make(chan time.Time)
	clock := newFindingClock()
	var scans atomic.Int32
	f := newFeed(source{
		scan: func(context.Context) inventory {
			return inventory{machines: map[string]string{"scan": strconv.Itoa(int(scans.Add(1)))}}
		},
		project: func(inv inventory) Snapshot { return Snapshot{Hub: inv.machines["scan"]} },
	})
	f.gap = time.Hour
	go f.run(ctx, events, ticks, clock.Now)
	defer func() { cancel(); <-f.done }()

	first := make(chan []byte, 1)
	f.add <- first
	if n := frame(t, first); n != 1 {
		t.Fatalf("frame %d, want 1", n)
	}
	// A poll inside the gap waits for the gap's end.
	ticks <- clock.Now()
	f.remove <- first
	next := make(chan []byte, 1)
	f.add <- next
	if n := frame(t, next); n != 2 {
		t.Fatalf("the next browser got frame %d, want a new scan's", n)
	}
}

// findingAssets is the shape of the dashboard bundle: esbuild's hashed
// bundles, unhashed fonts and licence files, and one name of each kind
// that is not esbuild's hash.
var findingAssets = fstest.MapFS{
	"index.html":                                          {Data: []byte("<!doctype html><h1>Hub</h1>")},
	"assets/app-IGV2LPPV.js":                              {Data: []byte("app")},
	"assets/app-P5PVUOTB.css":                             {Data: []byte("body{}")},
	"assets/app-ABCD1234.js":                              {Data: []byte("not a hash")},
	"assets/app-abcdefgh.js":                              {Data: []byte("not a hash")},
	"assets/theme-boot.js":                                {Data: []byte("theme")},
	"assets/fonts/geist-variable.woff2":                   {Data: []byte("wOF2")},
	"assets/fonts/jetbrains-mono-variable.woff2":          {Data: []byte("wOF2")},
	"assets/fonts/material-symbols-outlined-subset.woff2": {Data: []byte("wOF2")},
	"assets/fonts/LICENSE-geist.txt":                      {Data: []byte("licence")},
	"assets/THIRD_PARTY_LICENCES.md":                      {Data: []byte("# Licences")},
	"assets/notes.zzz":                                    {Data: []byte("plain words")},
}

func serveFinding(t *testing.T, files fs.FS, name string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	serveFile(files, w, httptest.NewRequest("GET", "/"+name, nil))
	if w.Code != 200 {
		t.Fatalf("%s: %d", name, w.Code)
	}
	return w
}

// 5.harness-review.3: only esbuild's content-hashed names are immutable;
// fonts and other unhashed assets are revalidated.
func TestReviewFinding5HR3_UnhashedAssetsAreNotImmutable(t *testing.T) {
	const immutable = "public, max-age=31536000, immutable"
	for name, want := range map[string]string{
		"":                                  "no-cache",
		"assets/app-IGV2LPPV.js":            immutable,
		"assets/app-P5PVUOTB.css":           immutable,
		"assets/app-ABCD1234.js":            "no-cache",
		"assets/app-abcdefgh.js":            "no-cache",
		"assets/theme-boot.js":              "no-cache",
		"assets/fonts/geist-variable.woff2": "no-cache",
		"assets/fonts/jetbrains-mono-variable.woff2":          "no-cache",
		"assets/fonts/material-symbols-outlined-subset.woff2": "no-cache",
		"assets/fonts/LICENSE-geist.txt":                      "no-cache",
		"assets/THIRD_PARTY_LICENCES.md":                      "no-cache",
	} {
		if got := serveFinding(t, findingAssets, name).Header().Get("Cache-Control"); got != want {
			t.Errorf("%q: Cache-Control %q, want %q", name, got, want)
		}
	}
	// The embedded bundle's fonts carry no hash in their names.
	fonts, err := fs.Glob(bundle, "dist/assets/fonts/*.woff2")
	if err != nil || len(fonts) == 0 {
		t.Fatal(fonts, err)
	}
	files, _ := fs.Sub(bundle, "dist")
	for _, font := range fonts {
		name := "assets/fonts/" + path.Base(font)
		if got := serveFinding(t, files, name).Header().Get("Cache-Control"); got != "no-cache" {
			t.Errorf("bundled %s: Cache-Control %q", name, got)
		}
	}
}

// 5.harness-review.4: every asset goes out with a Content-Type: the
// dashboard's own types from a fixed table on every host, and anything
// else from the extension or by sniffing, never an empty header.
func TestReviewFinding5HR4_EveryAssetHasAContentType(t *testing.T) {
	for name, want := range map[string]string{
		"":                                  "text/html; charset=utf-8",
		"assets/app-IGV2LPPV.js":            "text/javascript; charset=utf-8",
		"assets/app-P5PVUOTB.css":           "text/css; charset=utf-8",
		"assets/fonts/geist-variable.woff2": "font/woff2",
		"assets/fonts/LICENSE-geist.txt":    "text/plain; charset=utf-8",
		"assets/THIRD_PARTY_LICENCES.md":    "text/markdown; charset=utf-8",
		"assets/notes.zzz":                  "text/plain; charset=utf-8", // sniffed
	} {
		if got := serveFinding(t, findingAssets, name).Header().Get("Content-Type"); got != want {
			t.Errorf("%q: Content-Type %q, want %q", name, got, want)
		}
	}
}

// 6.harness-review.1: the dashboard certificate names only addresses that
// stay put, and a stored certificate that still covers every name is
// kept, so a laptop's address churn does not change the fingerprint.
func TestReviewFinding6HR1_CertificateSurvivesAddressChurn(t *testing.T) {
	addrs := func(prefixes ...string) []net.Addr {
		var out []net.Addr
		for _, prefix := range prefixes {
			ip, network, err := net.ParseCIDR(prefix)
			if err != nil {
				t.Fatal(err)
			}
			network.IP = ip
			out = append(out, network)
		}
		return out
	}
	t.Run("link-local and IPv6 interface addresses are left out", func(t *testing.T) {
		_, ips := certificateNames("bench", "", addrs("127.0.0.1/8", "::1/128", "169.254.10.20/16", "fe80::1/64", "2001:db8::8/64", "192.0.2.42/24"))
		if want := []netip.Addr{netip.MustParseAddr("192.0.2.42")}; !slices.Equal(ips, want) {
			t.Fatal(ips)
		}
		// An advertised IPv6 literal is still named.
		_, ips = certificateNames("bench", "[2001:db8::8]:7433", addrs("2001:db8::9/64", "192.0.2.42/24"))
		if want := []netip.Addr{netip.MustParseAddr("192.0.2.42"), netip.MustParseAddr("2001:db8::8")}; !slices.Equal(ips, want) {
			t.Fatal(ips)
		}
	})
	now := time.Now().UTC().Truncate(time.Second)
	read := func(dir string, dns []string, ips []netip.Addr) []byte {
		t.Helper()
		pair, err := storedCertificate(dir, dns, ips, now)
		if err != nil {
			t.Fatal(err)
		}
		return pair.Certificate[0]
	}
	t.Run("a vanished IPv4 address keeps the certificate", func(t *testing.T) {
		dir := t.TempDir()
		dns := []string{"bench", "bench.local"}
		both := read(dir, dns, []netip.Addr{netip.MustParseAddr("192.0.2.4"), netip.MustParseAddr("198.51.100.7")})
		if !bytes.Equal(both, read(dir, dns, []netip.Addr{netip.MustParseAddr("192.0.2.4")})) {
			t.Fatal("an address that went away minted a new certificate")
		}
		if !bytes.Equal(both, read(dir, dns[:1], nil)) {
			t.Fatal("a subset of the names minted a new certificate")
		}
		if bytes.Equal(both, read(dir, dns, []netip.Addr{netip.MustParseAddr("203.0.113.9")})) {
			t.Fatal("a new IPv4 address kept a certificate that does not name it")
		}
	})
	t.Run("a rotated IPv6 address keeps the fingerprint", func(t *testing.T) {
		dir := t.TempDir()
		dns, ips := certificateNames("bench", "", addrs("192.0.2.42/24", "2001:db8::8/64", "fe80::1/64"))
		first := read(dir, dns, ips)
		dns, ips = certificateNames("bench", "", addrs("192.0.2.42/24", "2001:db8::9/64", "fe80::2/64"))
		if !bytes.Equal(first, read(dir, dns, ips)) {
			t.Fatal("a rotated IPv6 address minted a new certificate")
		}
	})
}
