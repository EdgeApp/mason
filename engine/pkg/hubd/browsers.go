package hubd

// browsers.go: a hub's browser pool (pkg/browsers). Only the two hub
// constructors (maestro-d-hub and Mason's engine) build one; a plain
// daemon, and Mason's engine under MASON_ENGINE_DISCOVERY=mock, have none.
// The pool's browsers are listed beside the discovered devices, shared
// (they exist only because config.json asks for them), leased like any
// device, and attached with the settings the pool gives each, whoever the
// caller is.

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// browserState is what the hub keeps beside its pool.
type browserState struct {
	// publish serialises the browser publishes, each from its read of the
	// listing to its last event, so none swaps in a listing older than
	// the one before it. It is taken before mu, never inside it: the
	// listing takes mu (noteBrowsers).
	publish sync.Mutex
	mu      sync.Mutex
	// listed are the browser ids last published; seen, those any listing
	// returned since, so a caller that saw one is told when it goes.
	listed, seen []string
	// announced are the browser ids any listing or publish has ever
	// returned. A remote feed passes their lease ends and detaches after
	// they leave the listing (remoteEvent).
	announced []string
	// published is set once listed is known: by the hub's start
	// (listBrowsersAtStart) or a publish. Before, a listed browser is
	// reported as updated, not new.
	published bool
	// local maps a browser attached outside any lease to its profile's
	// name (browsers.LocalLease); its detach removes the profile.
	local map[string]string
	// attaching counts the attaches outside a lease under way on each
	// browser. A detach that ends while one waits for it leaves the
	// profile to that attach, whose own detach removes it.
	attaching map[string]int
	// drivers are the drivers of the browsers open now, by device id, each
	// from its attach until its cleanup.
	drivers map[string]*openBrowser
}

// openBrowser is one browser's driver while it is attached.
type openBrowser struct{ driver core.Driver }

// UseBrowsers keeps pool on the hub, for its start, its first probe, the
// attach settings, the lease teardown and its stop, and returns deps with
// the pool: /v1/host/browsers answers from it, the listing appends its
// browsers for platform "" and web, and opening a driver on a browser id
// the pool does not list is DEVICE_NOT_FOUND. After a browser opens, its
// fingerprint goes to the pool, which re-probes when it differs, and its
// driver serves the device's devtools forwards until it closes
// (browserDevTools). Call it before daemon.New.
func (s *Server) UseBrowsers(pool *browsers.Pool, deps daemon.Deps) daemon.Deps {
	s.browsers = pool
	pool.Bind(s.browserHeld, s.publishBrowsers)
	deps.Browsers = pool
	s.devtools = s.browserDevTools
	if list := deps.ListDevices; list != nil {
		deps.ListDevices = func(platform string) []daemon.DeviceInfo {
			out := list(platform)
			if platform == "" || strings.EqualFold(platform, "web") {
				browsers := pool.Devices()
				s.noteBrowsers(browsers)
				out = append(out, browsers...)
			}
			return out
		}
	}
	if open := deps.NewDriver; open != nil {
		deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			browser := pool.Lookup(id)
			if daemon.IsBrowserID(id) && !browser {
				return nil, daemon.DriverInfo{}, nil, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found: this hub offers no such browser", id)
			}
			driver, info, cleanup, err := open(ctx, id, cfg)
			if err == nil && browser {
				info.Kind = daemon.BrowserKind
				go observeFingerprint(pool, driver)
				cleanup = s.browserOpened(id, driver, cleanup)
			}
			return driver, info, cleanup, err
		}
	}
	return deps
}

// browserOpened keeps driver as the one open on browser id until the
// returned cleanup, which then runs cleanup.
func (s *Server) browserOpened(id string, driver core.Driver, cleanup func()) func() {
	b := &openBrowser{driver: driver}
	s.browserLocal.mu.Lock()
	if s.browserLocal.drivers == nil {
		s.browserLocal.drivers = map[string]*openBrowser{}
	}
	s.browserLocal.drivers[id] = b
	s.browserLocal.mu.Unlock()
	return func() {
		s.browserLocal.mu.Lock()
		if s.browserLocal.drivers[id] == b {
			delete(s.browserLocal.drivers, id)
		}
		s.browserLocal.mu.Unlock()
		if cleanup != nil {
			cleanup()
		}
	}
}

// browserDevTools is the DevTools endpoint of the browser open on device
// id, which its driver serves.
func (s *Server) browserDevTools(id string) (http.Handler, error) {
	s.browserLocal.mu.Lock()
	b := s.browserLocal.drivers[id]
	s.browserLocal.mu.Unlock()
	if b == nil {
		return nil, fmt.Errorf("no browser is open on %s", id)
	}
	if d, ok := core.Unwrap(b.driver).(interface{ DevToolsHandler() http.Handler }); ok {
		if h := d.DevToolsHandler(); h != nil {
			return h, nil
		}
	}
	return nil, errNoDevTools
}

// observeFingerprint hands a browser's fingerprint to the pool: a GPU-off
// browser's (Generic) only as its version, since its GPU drivers are never
// the probe's.
func observeFingerprint(pool *browsers.Pool, driver core.Driver) {
	inner := core.Unwrap(driver)
	fp, ok := inner.(interface{ Fingerprint() (string, error) })
	if !ok {
		return
	}
	v, err := fp.Fingerprint()
	if err != nil {
		logger.Info("browser fingerprint: %v", err)
		return
	}
	if off, ok := inner.(interface{ GPUOff() bool }); ok && off.GPUOff() {
		pool.ObserveVersion(cdp.FingerprintVersion(v))
		return
	}
	pool.Observe(v)
}

// BrowserCounts is config.json's browsers block, read live at each call:
// all zeros before Bind and without the block.
func (s *Server) BrowserCounts() netshape.Browsers {
	if s.config == nil {
		return netshape.Browsers{}
	}
	if cfg := s.DeviceConfig(); cfg != nil {
		return cfg.Browsers
	}
	return netshape.Browsers{}
}

// Ready starts the browser probe of the hub's start, once it serves.
func (s *Server) Ready() {
	if s.browsers != nil {
		s.browsers.Ready()
	}
}

// listBrowsersAtStart sets listed to the pool's browsers, announces them
// and marks them published, unless a publish already did. The listing is
// read before mu: it reads the counts and asks the lease table, and
// nothing is read under browserLocal.mu.
func (s *Server) listBrowsersAtStart() {
	s.browserLocal.publish.Lock()
	defer s.browserLocal.publish.Unlock()
	devs := s.browsers.Devices()
	s.browserLocal.mu.Lock()
	defer s.browserLocal.mu.Unlock()
	if s.browserLocal.published {
		return
	}
	s.browserLocal.listed = nil
	for _, d := range devs {
		s.browserLocal.listed = append(s.browserLocal.listed, d.ID)
	}
	s.browserLocal.announce(s.browserLocal.listed)
	s.browserLocal.published = true
}

// noteBrowsers keeps the browsers a listing returned until the next
// publish, which reports each that has gone.
func (s *Server) noteBrowsers(devs []daemon.DeviceInfo) {
	s.browserLocal.mu.Lock()
	defer s.browserLocal.mu.Unlock()
	for _, d := range devs {
		if !slices.Contains(s.browserLocal.seen, d.ID) {
			s.browserLocal.seen = append(s.browserLocal.seen, d.ID)
		}
	}
	s.browserLocal.announce(s.browserLocal.seen)
}

// announce adds ids to announced. Call it with mu held.
func (b *browserState) announce(ids []string) {
	for _, id := range ids {
		if !slices.Contains(b.announced, id) {
			b.announced = append(b.announced, id)
		}
	}
}

// browserAnnounced reports whether browser id was ever listed: a remote
// caller may have seen it, so the end of its lease or attach reaches a
// remote feed even after the browser left the listing.
func (s *Server) browserAnnounced(id string) bool {
	if s.browsers == nil || !daemon.IsBrowserID(id) {
		return false
	}
	s.browserLocal.mu.Lock()
	defer s.browserLocal.mu.Unlock()
	return slices.Contains(s.browserLocal.announced, id)
}

// browserHeld reports whether browser id is leased or attached: a
// withdrawn browser stays listed until it is neither.
func (s *Server) browserHeld(id string) bool {
	if s.Server == nil || s.leases == nil {
		return false
	}
	if _, ok := s.leases.liveFor(id); ok {
		return true
	}
	rec, ok := s.Registry().Record(id)
	return ok && rec.Attached
}

// reservationStart is the sweeper's look at reservation e whose start has
// come: reservationHold's, and for a browser whether the pool still
// offers it. A browser withdrawn before the start (its set lost a
// capability, or its count went down) is missed, as a vanished device
// is: only a lease live at the withdrawal keeps its browser.
func (s *Server) reservationStart(e *leaseEntry, now time.Time) (wait bool, fail string) {
	if daemon.IsBrowserID(e.device) {
		why := "this hub offers no browsers"
		if s.browsers != nil {
			why = s.browsers.Unoffered(e.device)
		}
		if why != "" {
			return false, fmt.Sprintf("browser %s: %s", e.device, why)
		}
	}
	return s.reservationHold(e, now)
}

// browserShared reports whether id is a browser the pool lists: a remote
// caller may attach it, with the pool's settings.
func (s *Server) browserShared(id string) bool {
	return s.browsers != nil && daemon.IsBrowserID(id) && s.browsers.Lookup(id)
}

// browserAttach overlays the pool's settings for browser id on cfg: under
// lease e that lease's profile, else one of the attach's own, removed at
// its detach. A remote caller's browser is web-only: it navigates to
// http, https and about:blank, never to the host's files or the browser's
// own pages, and reaches nothing on the host's loopback; its LAN stays in
// reach (hub.md, "Browser devices").
//
// Outside a lease the attach is counted until done reports how it ended:
// a detach of an earlier session that ends meanwhile (the attach waits
// for it) keeps the profile for this one, and an attach that leaves the
// browser detached removes it. done is nil under a lease.
func (s *Server) browserAttach(id string, e *leaseEntry, cfg *daemon.AttachConfig, remote bool) (*daemon.AttachConfig, func(attached bool), *daemon.Error) {
	var profile string
	var done func(bool)
	if e != nil {
		profile = e.id
	} else {
		s.browserLocal.mu.Lock()
		if s.browserLocal.local == nil {
			s.browserLocal.local = map[string]string{}
			s.browserLocal.attaching = map[string]int{}
		}
		profile = s.browserLocal.local[id]
		if profile == "" {
			profile = browsers.LocalLease()
			s.browserLocal.local[id] = profile
		}
		s.browserLocal.attaching[id]++
		s.browserLocal.mu.Unlock()
		done = func(attached bool) { s.browserAttachDone(id, attached) }
	}
	a, err := s.browsers.Attach(id, profile)
	if err != nil {
		if done != nil {
			done(false)
		}
		return nil, nil, err
	}
	a.WebOnly = remote
	out := a.Apply(*cfg)
	return &out, done, nil
}

// browserAttachDone ends an attach outside a lease that browserAttach
// counted. When it left the browser detached and no other attach is
// under way, the profile goes, as a detach would remove it.
func (s *Server) browserAttachDone(id string, attached bool) {
	s.browserLocal.mu.Lock()
	s.browserLocal.attaching[id]--
	if s.browserLocal.attaching[id] > 0 || attached {
		s.browserLocal.mu.Unlock()
		return
	}
	delete(s.browserLocal.attaching, id)
	s.browserLocal.mu.Unlock()
	if rec, ok := s.Registry().Record(id); ok && rec.Attached {
		return // an earlier session is still attached: its detach removes it
	}
	s.browserDetached(id)
}

// browserDetached removes the profile of a browser attached outside any
// lease, once it is detached, unless an attach under way waits to reuse
// it.
func (s *Server) browserDetached(id string) {
	if s.browsers == nil || !daemon.IsBrowserID(id) {
		return
	}
	s.browserLocal.mu.Lock()
	if s.browserLocal.attaching[id] > 0 {
		s.browserLocal.mu.Unlock()
		return
	}
	profile := s.browserLocal.local[id]
	delete(s.browserLocal.local, id)
	s.browserLocal.mu.Unlock()
	if profile != "" {
		s.browsers.EndLease(profile)
	}
	s.publishBrowserChanges()
}

// publishBrowsers publishes what a probe or a count changed in what the
// pool offers: device.shared for each browser it lists now and did not at
// the last publish, device.unshared for each it no longer lists, and
// device.updated for each it lists still. A remote caller's feed drops a
// device's events once shared() is false for it, which for a browser is
// once the pool stops listing it, but passes device.unshared, and a
// browser's device.detached and lease end after it left the listing.
func (s *Server) publishBrowsers() { s.publishBrowserList(true) }

// publishBrowserChanges publishes only the browsers that joined or left
// the listing: a withdrawn browser leaves it when its lease or attach
// ends.
func (s *Server) publishBrowserChanges() { s.publishBrowserList(false) }

// publishBrowserList runs one publish at a time (browserState.publish):
// a config change's goroutine, a probe's Changed, a lease teardown and a
// detach each publish, and a publish that read the listing first must
// not swap it in after a later one.
func (s *Server) publishBrowserList(kept bool) {
	if s.browsers == nil || s.Server == nil {
		return
	}
	s.browserLocal.publish.Lock()
	defer s.browserLocal.publish.Unlock()
	var now []string
	for _, d := range s.browsers.Devices() {
		now = append(now, d.ID)
	}
	s.browserLocal.mu.Lock()
	before, seen, known := s.browserLocal.listed, s.browserLocal.seen, s.browserLocal.published
	s.browserLocal.listed, s.browserLocal.seen, s.browserLocal.published = now, nil, true
	s.browserLocal.announce(now)
	s.browserLocal.mu.Unlock()
	ids := slices.Compact(slices.Sorted(slices.Values(slices.Concat(before, seen, now))))
	for _, id := range ids {
		was, is := slices.Contains(before, id), slices.Contains(now, id)
		ev := daemon.Event{Device: id}
		switch {
		case !is:
			ev.Type, ev.PreviouslyShared = "device.unshared", true
		case !was && known:
			ev.Type = "device.shared"
		case kept || !was:
			ev.Type = "device.updated"
		default:
			continue
		}
		s.Events().Publish(ev)
	}
}
