package hubd

import (
	"errors"
	"os"
	"reflect"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// configCache publishes immutable snapshots. A broken edit leaves every consumer
// (admission, listings and attached shapers) on the same last good snapshot.
//
// A change resets derived state under mu and takes a ticket; its callback
// runs with mu released once every earlier ticket's callback has run, so
// transitions publish their events in the order they took effect. A read
// that finds a change hands its callback to a goroutine of its own and
// returns: a reader may hold any hub lock (the lease table's, a browser
// pool's), and the callback takes them, so no read ever runs a callback or
// waits for a turn. Only edit, whose caller holds no hub lock, publishes
// its own change before it returns.
type configCache struct {
	mu          sync.Mutex
	publish     sync.Mutex // guards turn and its condition
	turnCond    *sync.Cond
	issued      uint64 // tickets handed out, under mu
	turn        uint64 // the ticket whose callback may run next, under publish
	path        string
	nextCheck   time.Time
	info        os.FileInfo
	fresh       bool // the file was read within mtimeSettles of its last write
	config      *netshape.Config
	configError error
	warned      map[string]bool
	statFailed  bool
	load        func(string) (*netshape.Config, error)
	warn        func(string, ...any)
	reset       func()
	changed     func(old, current *netshape.Config)
}

// transition is a published change from old to current, in ticket order.
type transition struct {
	old, current *netshape.Config
	ticket       uint64
}

func newConfigCache(path string, reset func(), changed func(*netshape.Config, *netshape.Config)) *configCache {
	return &configCache{path: path, load: netshape.LoadConfig, warn: logger.Warn, reset: reset, changed: changed}
}

// mtimeSettles is how old a file's modification time must be, when the file
// is read, for an unchanged one to mean unchanged content. File systems keep
// the time in steps (a few milliseconds on Linux, up to 2 s on FAT), so a
// second write of the same length in one step looks like the first.
const mtimeSettles = 2 * time.Second

func sameFile(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Size() == b.Size() && a.ModTime().Equal(b.ModTime()) && a.Mode() == b.Mode() &&
		(runtime.GOOS == "windows" || os.SameFile(a, b))
}

func (c *configCache) snapshot(now time.Time, force bool) (*netshape.Config, error) {
	c.mu.Lock()
	cfg, t, err := c.snapshotLocked(now, force)
	c.mu.Unlock()
	if t != nil {
		go c.publishInTurn(t, c.changed)
	}
	return cfg, err
}

// edit publishes the file and its snapshot together. A concurrent reader may
// never reload the file before the mutation publishes its verified identities.
func (c *configCache) edit(write func() error, changed func(old, current *netshape.Config)) (*netshape.Config, error) {
	c.mu.Lock()
	if err := write(); err != nil {
		c.mu.Unlock()
		return nil, err
	}
	cfg, t, err := c.snapshotLocked(time.Now(), true)
	c.unlock(t, changed)
	return cfg, err
}

// unlock releases mu, then runs changed for a transition once every earlier
// transition's callback has finished. No one waits for a turn holding mu.
func (c *configCache) unlock(t *transition, changed func(old, current *netshape.Config)) {
	c.mu.Unlock()
	if t != nil {
		c.publishInTurn(t, changed)
	}
}

// publishInTurn waits for t's turn, runs changed, and passes the turn on.
func (c *configCache) publishInTurn(t *transition, changed func(old, current *netshape.Config)) {
	c.publish.Lock()
	if c.turnCond == nil {
		c.turnCond = sync.NewCond(&c.publish)
	}
	for c.turn != t.ticket {
		c.turnCond.Wait()
	}
	c.publish.Unlock()
	defer func() {
		c.publish.Lock()
		c.turn++
		c.turnCond.Broadcast()
		c.publish.Unlock()
	}()
	if changed != nil {
		changed(t.old, t.current)
	}
}

func (c *configCache) snapshotLocked(now time.Time, force bool) (*netshape.Config, *transition, error) {
	if !force && now.Before(c.nextCheck) {
		return c.config, nil, c.configError
	}
	c.nextCheck = now.Add(time.Second)
	info, err := os.Stat(c.path)
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if !force && c.config != nil && !c.statFailed && !c.fresh && err == nil && sameFile(c.info, info) {
		return c.config, nil, c.configError
	}
	c.info, c.statFailed = info, err != nil
	c.fresh = info != nil && now.Sub(info.ModTime()) < mtimeSettles
	var current *netshape.Config
	if err == nil {
		current, err = c.load(c.path)
	}
	if err != nil {
		if c.config == nil {
			c.config = &netshape.Config{}
		}
		if c.warned == nil {
			c.warned = make(map[string]bool)
		}
		if !c.warned[err.Error()] {
			c.warned[err.Error()] = true
			c.warn("config: %s is invalid (%v); still sharing %v", c.path, err, c.config.Shared)
		}
		c.configError = err
		return c.config, nil, err
	}
	old := c.config
	c.configError, c.warned = nil, nil
	// An unchanged file, rewritten or repaired, keeps its snapshot and needs no
	// device discovery.
	if old != nil && reflect.DeepEqual(old, current) {
		return old, nil, nil
	}
	c.config = current
	if old == nil {
		return current, nil, nil
	}
	if c.reset != nil {
		c.reset()
	}
	c.issued++
	return current, &transition{old, current, c.issued - 1}, nil
}

func (s *Server) DeviceConfig() *netshape.Config {
	cfg, _ := s.config.snapshot(time.Now(), false)
	return cfg
}

func (s *Server) configChanged(old, current *netshape.Config) {
	s.publishConfigChange(old, current, s.Registry().List(""))
	if old.Browsers != current.Browsers {
		s.publishBrowsers()
	}
}

// forgetShares drops every cached share answer when the config changes.
func (s *Server) forgetShares() {
	s.shareMu.Lock()
	s.shareGen++
	clear(s.sharedIDs)
	clear(s.shareSeen)
	s.shareMu.Unlock()
}

func (s *Server) publishConfigChange(old, current *netshape.Config, devices []daemon.DeviceInfo) {
	// A running AVD can be configured by two spellings. Compare the effective
	// public state once per device and include configured ids absent from discovery.
	seen := make(map[string]bool)
	for _, d := range devices {
		seen[d.ID] = true
		if d.Kind == "emulator" && d.Name != "" {
			seen[daemon.AVDPrefix+d.Name] = true
		}
		s.publishConfigTransition(d, old, current)
	}
	for _, ids := range [][]string{old.Shared, current.Shared} {
		for _, id := range ids {
			if !seen[id] {
				seen[id] = true
				s.publishConfigTransition(daemon.DeviceInfo{ID: id}, old, current)
			}
		}
	}
}

func (s *Server) publishConfigTransition(d daemon.DeviceInfo, old, current *netshape.Config) {
	was, now := s.publiclyShared(old, d), s.publiclyShared(current, d)
	ev := daemon.Event{Device: d.ID}
	switch {
	case was && !now:
		ev.Type, ev.PreviouslyShared = "device.unshared", true
	case !was && now:
		ev.Type = "device.shared"
	case now && (daemon.ConfigDescription(old, d) != daemon.ConfigDescription(current, d) ||
		s.configuredName(old, d) != s.configuredName(current, d)):
		ev.Type = "device.updated"
	default:
		return
	}
	if s.prep != nil && ev.Type != "device.updated" {
		// Not here: a config change can be seen with leaseMu held.
		go s.prep.shareChanged(d, now)
	}
	s.Events().Publish(ev)
}

// publiclyShared is the package's publiclyShared with this hub's mode.
func (s *Server) publiclyShared(cfg *netshape.Config, d daemon.DeviceInfo) bool {
	return publiclyShared(cfg, d, s.cfg.ShareLocal, s.cfg.ConfiguredSharing)
}

// publiclyShared reports whether remote callers see d: a cloud device, one
// config.json shares, or, with shareLocal (mason-engine serve
// --share-local), any device. The computer device only under configured
// sharing (Mason's engine), and only when config.json lists it.
// A browser device always: config.json's browsers block made it.
func publiclyShared(cfg *netshape.Config, d daemon.DeviceInfo, shareLocal, configured bool) bool {
	listed := slices.ContainsFunc(cfg.Shared, func(id string) bool { return daemon.ConfigNames(id, d) })
	if daemon.IsComputer(d) {
		return configured && listed
	}
	// A browser exists only because config.json asks for it.
	if daemon.IsBrowser(d) {
		return true
	}
	return d.Provider != "" || shareLocal || listed
}

// configuredEntry is the config.json entry that shares d, under configured
// sharing; false otherwise.
func (s *Server) configuredEntry(cfg *netshape.Config, d daemon.DeviceInfo) (netshape.Device, bool) {
	if !s.cfg.ConfiguredSharing || cfg == nil {
		return netshape.Device{}, false
	}
	for _, id := range cfg.Shared {
		if daemon.ConfigNames(id, d) {
			return cfg.Devices[id], true
		}
	}
	return netshape.Device{}, false
}

// configuredName is the name config.json gives d under configured
// sharing; "" when it gives none.
func (s *Server) configuredName(cfg *netshape.Config, d daemon.DeviceInfo) string {
	e, _ := s.configuredEntry(cfg, d)
	return e.Name
}

// engineConfig is config.json's engine block under configured sharing; nil
// without one, and on any other hub.
func (s *Server) engineConfig() *netshape.Engine {
	if !s.cfg.ConfiguredSharing || s.config == nil {
		return nil
	}
	return s.DeviceConfig().Engine
}

// WDATeam is daemon.Config.WDAFromConfig for Mason's engine: the team and
// bundle id of config.json's engine.wda, read live.
func (s *Server) WDATeam() (teamID, bundleID string, ok bool) {
	if e := s.engineConfig(); e != nil && e.WDA != nil {
		return e.WDA.TeamID, e.WDA.BundleID, true
	}
	return "", "", false
}
