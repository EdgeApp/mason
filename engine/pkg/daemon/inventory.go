package daemon

// inventory.go: what GET /v1/devices lists. Discovery (adb, simctl, usbmuxd)
// can take many seconds on a loaded host, while a mesh peer waits 3 s for
// the listing, so the listing is answered from a snapshot of the last
// discovery. Only the discovered device set is from the snapshot: registry
// records, leases, browsers and the config are applied to it on each request.

import (
	"context"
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
)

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

// inventory keeps the last discovery and refreshes it, one discovery at a
// time however many requests want one. Refreshes are numbered from 1 in the
// order they start, so "a refresh started after now" is any number past
// started.
type inventory struct {
	discover    func(platform string) []DeviceInfo
	fresh, wait time.Duration

	mu   sync.Mutex
	last *inventorySnapshot
	// started and ended are the numbers of the last refresh to start and
	// to end; wanted, the highest one a request asked for.
	started, ended, wanted uint64
	// valid is the first refresh that may answer for the devices as they
	// are now: invalidate moves it past every refresh already started.
	valid uint64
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
	return &inventory{discover: discover, fresh: fresh, wait: wait}
}

// invalidate marks what discovery has read, or is reading now, as older than
// a change to the devices.
func (i *inventory) invalidate() {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.valid = i.started + 1
}

// devices lists the discovered devices of platform ("" for all). Mock and
// web listings run no platform tool, so they are read live; so are the web
// entries of a full listing, since a browser pool changes without a
// discovery.
func (i *inventory) devices(ctx context.Context, platform string, req inventoryRequest) []DeviceInfo {
	if isWebPlatform(platform) || strings.EqualFold(platform, "mock") {
		return i.discover(platform)
	}
	snapshot := i.snapshot(ctx, req)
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
	return out
}

func isWebPlatform(platform string) bool { return strings.EqualFold(platform, "web") }

// snapshot answers the last discovery, first waiting for a newer one when
// the last is not fresh. The wait is bounded while the last one can still
// answer req, and otherwise ends with the refresh or with ctx.
func (i *inventory) snapshot(ctx context.Context, req inventoryRequest) []DeviceInfo {
	i.mu.Lock()
	need := i.valid
	if req.noCache {
		need = i.started + 1
	}
	current := i.last != nil && i.last.refresh >= need
	if current && time.Since(i.last.at) < i.fresh {
		defer i.mu.Unlock()
		return i.last.devices
	}
	// The refresh in flight will do, unless it started too early.
	target := i.started + 1
	if i.running != nil {
		target = max(i.started, need)
	}
	i.wanted = max(i.wanted, target)
	if i.running == nil {
		i.startLocked()
	}
	var expired <-chan time.Time
	if current || (req.mesh && !req.noCache && i.last != nil) {
		timer := time.NewTimer(i.wait)
		defer timer.Stop()
		expired = timer.C
	}
	for waiting := true; waiting && i.ended < target; {
		running := i.running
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
	if i.last == nil {
		return nil
	}
	return i.last.devices
}

// startLocked starts the next refresh. It belongs to no request, so a caller
// that gives up does not end it.
func (i *inventory) startLocked() {
	i.started++
	i.running = make(chan struct{})
	go i.refresh(i.started, i.running)
}

// refresh runs one discovery, and starts the next when a request wants one
// newer than this. A discovery that panics leaves the last snapshot.
func (i *inventory) refresh(number uint64, done chan struct{}) {
	devices, err := i.read()
	if err != nil {
		logger.Error("device discovery: %v", err)
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if err == nil {
		i.last = &inventorySnapshot{devices: devices, refresh: number, at: time.Now()}
	}
	i.ended = number
	i.running = nil
	if i.wanted > number {
		i.startLocked()
	}
	close(done)
}

// read is one full discovery, without the web entries that devices reads
// live.
func (i *inventory) read() (out []DeviceInfo, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("panicked: %v", r)
		}
	}()
	for _, d := range i.discover("") {
		if !isWebPlatform(d.Platform) {
			out = append(out, d)
		}
	}
	return out, nil
}
