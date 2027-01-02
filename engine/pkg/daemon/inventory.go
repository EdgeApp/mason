package daemon

// inventory.go: what GET /v1/devices lists. Discovery (adb, simctl, usbmuxd)
// can take many seconds on a loaded host, while a mesh peer waits 3 s for
// the listing, so the listing is answered from a snapshot of the last
// discovery. Only the discovered device set is from the snapshot: registry
// records, leases, browsers and the config are applied to it on each request.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// defaultInventoryFresh is how long a snapshot is answered as it is.
	defaultInventoryFresh = 2 * time.Second
	// defaultInventoryWait is how long a request waits for a refresh when
	// an older snapshot can answer it.
	defaultInventoryWait = time.Second
	// inventoryMaxAge is how old a snapshot may be and still answer in place
	// of the refresh under way. Nothing refreshes it between requests, so
	// the first one after an idle spell finds an old one.
	inventoryMaxAge = 10 * time.Second
	// inventoryMeshMaxAge is inventoryMaxAge for a peer's fan-out, which
	// gives up after 3 s: as long as a hub's last good listing stands in.
	inventoryMeshMaxAge = 10 * time.Minute
)

// errNoDiscovery is a listing asked for before any discovery has succeeded.
var errNoDiscovery = errors.New("device discovery failed; the engine's log says why")

// inventoryRequest is how a listing was asked for.
type inventoryRequest struct {
	// noCache wants a discovery that starts after the request.
	noCache bool
	// mesh is a peer's fan-out: it never waits past the inventory's wait
	// while any snapshot exists.
	mesh bool
}

// inventorySnapshot is one discovery's answer.
type inventorySnapshot struct {
	devices []DeviceInfo
	// refresh is the number of the refresh that made it, at when it ended.
	refresh uint64
	at      time.Time
}

// inventory keeps the last discovery and refreshes it. A listing of one
// phone platform has a discovery of its own, so adb never waits for the
// iPhones' tools; the last full one can answer it too. Each platform runs
// one discovery at a time however many requests want one. Refreshes are
// numbered from 1 in the order they start, so "a refresh started after now"
// is any number past started.
type inventory struct {
	discover    func(platform string) []DeviceInfo
	fresh, wait time.Duration
	// seen, when set, is given each live discovery's devices before any
	// listing is answered with them; a snapshot is not given again.
	seen func(began time.Time, platform string, devs []DeviceInfo)

	mu sync.Mutex
	// started is the number of the last refresh to start.
	started uint64
	// valid is the first refresh that may answer for the devices as they
	// are now: invalidate moves it past every refresh already started.
	valid uint64
	scans map[string]*inventoryScan
}

// inventoryScan is the discovery of one platform ("" for every one).
type inventoryScan struct {
	platform string
	last     *inventorySnapshot
	// number is the last refresh to start, ended the last to end.
	number, ended uint64
	// again: a request wants a refresh newer than the one in flight.
	again bool
	// running is closed when the refresh in flight ends; nil without one.
	running chan struct{}
}

func newInventory(discover func(platform string) []DeviceInfo, fresh, wait time.Duration) *inventory {
	if fresh <= 0 {
		fresh = defaultInventoryFresh
	}
	if wait <= 0 {
		wait = defaultInventoryWait
	}
	i := &inventory{discover: discover, fresh: fresh, wait: wait, scans: map[string]*inventoryScan{}}
	for _, platform := range []string{"", "android", "ios"} {
		i.scans[platform] = &inventoryScan{platform: platform}
	}
	return i
}

// invalidate marks what discovery has read, or is reading now, as older than
// a change to the devices.
func (i *inventory) invalidate() {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.valid = i.started + 1
}

// devices lists the discovered devices of platform ("" for all). Only adb,
// simctl, usbmuxd and devicectl are slow, so every other platform is read
// live; so are the web entries of a full listing, since a browser pool
// changes without a discovery. It fails when ctx ends, or the discovery
// fails, before there is a snapshot to answer with.
func (i *inventory) devices(ctx context.Context, platform string, req inventoryRequest) ([]DeviceInfo, error) {
	scan := i.scans[strings.ToLower(platform)]
	if scan == nil {
		began := time.Now()
		devs := i.discover(platform)
		if i.seen != nil && !isWebPlatform(platform) {
			i.seen(began, platform, devs)
		}
		return devs, nil
	}
	snapshot, err := i.snapshot(ctx, scan, req)
	if err != nil {
		return nil, err
	}
	out := make([]DeviceInfo, 0, len(snapshot))
	for _, d := range snapshot {
		if platform == "" || strings.EqualFold(d.Platform, platform) {
			out = append(out, d)
		}
	}
	if platform == "" {
		for _, d := range i.discover("web") {
			if isWebPlatform(d.Platform) {
				out = append(out, d)
			}
		}
	}
	return out, nil
}

func isWebPlatform(platform string) bool { return strings.EqualFold(platform, "web") }

// snapshot answers the last discovery, first waiting for a newer one when
// the last is not fresh. The wait is bounded while the last one can still
// answer req, and otherwise ends with the refresh or with ctx.
func (i *inventory) snapshot(ctx context.Context, scan *inventoryScan, req inventoryRequest) ([]DeviceInfo, error) {
	i.mu.Lock()
	need := i.valid
	if req.noCache {
		need = i.started + 1
	}
	last := i.lastLocked(scan)
	var age time.Duration
	if last != nil {
		age = time.Since(last.at)
	}
	current := last != nil && last.refresh >= need
	if current && age < i.fresh {
		defer i.mu.Unlock()
		return last.devices, nil
	}
	standsIn := current && age < inventoryMaxAge ||
		last != nil && req.mesh && !req.noCache && age < inventoryMeshMaxAge
	if scan.running == nil {
		i.startLocked(scan)
	}
	// The refresh in flight will do, unless it started too early.
	target := scan.number
	if target < need {
		target = need
		scan.again = true
	}
	var expired <-chan time.Time
	if standsIn {
		timer := time.NewTimer(i.wait)
		defer timer.Stop()
		expired = timer.C
	}
	for waiting := true; waiting && scan.ended < target; {
		running := scan.running
		i.mu.Unlock()
		select {
		case <-running:
		case <-expired:
			waiting = false
		case <-ctx.Done():
			waiting = false
		}
		i.mu.Lock()
	}
	defer i.mu.Unlock()
	if !standsIn && scan.ended < target {
		return nil, ctx.Err()
	}
	last = i.lastLocked(scan)
	if last == nil || !standsIn && last.refresh < target {
		return nil, errNoDiscovery
	}
	return last.devices, nil
}

// lastLocked is the newest snapshot with scan's platform: its own, or the
// full one.
func (i *inventory) lastLocked(scan *inventoryScan) *inventorySnapshot {
	full := i.scans[""].last
	if scan.last == nil || (full != nil && full.refresh > scan.last.refresh) {
		return full
	}
	return scan.last
}

// startLocked starts scan's next refresh. It belongs to no request, so a
// caller that gives up does not end it.
func (i *inventory) startLocked(scan *inventoryScan) {
	i.started++
	scan.number, scan.again = i.started, false
	scan.running = make(chan struct{})
	go i.refresh(scan, scan.number, scan.running)
}

// refresh runs one discovery, and starts the next when a request wants one
// newer than this. A discovery that panics leaves the last snapshot.
func (i *inventory) refresh(scan *inventoryScan, number uint64, done chan struct{}) {
	devices, err := i.read(scan.platform)
	if err != nil {
		logger.Error("device discovery: %v", err)
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if err == nil {
		scan.last = &inventorySnapshot{devices: devices, refresh: number, at: time.Now()}
	}
	scan.ended = number
	scan.running = nil
	if scan.again {
		i.startLocked(scan)
	}
	close(done)
}

// read is one discovery of platform, without the web entries that devices
// reads live.
func (i *inventory) read(platform string) (out []DeviceInfo, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panicked: %v", r)
		}
	}()
	began := time.Now()
	for _, d := range i.discover(platform) {
		if !isWebPlatform(d.Platform) {
			out = append(out, d)
		}
	}
	if i.seen != nil {
		i.seen(began, platform, out)
	}
	return out, nil
}
