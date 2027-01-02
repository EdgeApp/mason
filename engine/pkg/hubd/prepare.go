package hubd

// prepare.go: device preparation and address reads, on Mason's engine
// only (daemon.Config.PrepareDevices).
//
// Every physical phone the hub shares (a USB or network iPhone, an adb
// Android phone that config.json lists) is prepared as soon as it appears
// or becomes shared, and before anyone can lease it:
//
//  1. iOS: a maintenance session, the attach a lease's session uses,
//     owned by the hub, signed with the team config.json's engine.wda
//     names. A WebDriverAgent that does not answer makes the iPhone
//     failed: unleasable, retried every PrepareRetry, when it reconnects
//     and when the node's WebDriverAgent build is done (masond asks for
//     it then). A USB iPhone whose failure says Xcode cannot find its
//     destination is re-enumerated on USB and prepared again
//     (prepare_reenumerate.go). Without engine.wda (the master has no Apple team for test
//     devices) there is no WebDriverAgent to try: the step is skipped and
//     the iPhone is ready with no address, leasable as before, the
//     caller's own team signing at attach.
//  2. The Wi-Fi IPv4 address: WebDriverAgent's /status (ios.ip) inside the
//     same session, or one adb shell (prepare_address.go). It never fails
//     preparation: a phone without an address is ready and leasable,
//     with the reason, and read again every PrepareRetry.
//
// An idle ready phone's address is read again once it is AddressStale old,
// under a probe hold (unavailable; a lease request waits for it), and at
// the end of a released or expired lease when it is that old. A phone whose
// last answer was a failure is read, or prepared when its retry has come, at
// the end of any lease (prepare_state.go). A prepared iPhone is also woken
// (its maintenance session wakes a locked, passcode-less screen) at the end
// of every released or expired lease and on every idle tick: the wake is
// queued for the iOS lane and takes the probe hold only once it has it, a
// lease request cancels a wake still queued, and a tick's wakes spend at
// most tickWakeShare in the lane. Nothing is read on a phone that has a lease, an attach, an owner or a step in
// flight.
//
// A maintenance session that passes its limit is left to end alone, counted in
// prepState.outlived, and no tick starts another on that phone meanwhile. What
// it says then still counts (late): a driver that did not start makes the
// iPhone failed, one that works makes it ready, and one not heard of after
// lateMax, the WebDriverAgent build not counted, does not start. The retry of an iPhone whose driver did not start,
// for anything but its destination, leaves the lane after probeHoldMax; its
// session goes on to prepareMax, and ends when the record is dropped.
//
// Simulators, emulators, cloud devices, TVs, the computer device
// and mocks are never prepared; a mock lists the address and preparation
// state its MAESTRO_D_MOCK_DEVICE_PROPS give it.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

const (
	// addressStale is how old an idle phone's address gets before it is
	// read again (ADDRESS_STALE; daemon.Config.AddressStale replaces it).
	addressStale = 30 * time.Minute
	// prepareRetry is how soon a failed iPhone, or a phone with no address,
	// is tried again (PREPARE_RETRY; daemon.Config.PrepareRetry).
	prepareRetry = 5 * time.Minute
	// restartedRetry replaces it for an address until restartedFor after a
	// restart began: a phone may be back before its Wi-Fi.
	restartedRetry = 15 * time.Second
	restartedFor   = 10 * time.Minute
	// probeTick is how often the hub looks for phones to prepare or read.
	probeTick = 60 * time.Second
	// reservationPrepWait is how long a reservation whose start has come
	// waits for its phone's preparation.
	reservationPrepWait = 2 * time.Minute
)

// Variables for tests.
var (
	// prepareMax bounds a preparation: an iOS one may install
	// WebDriverAgent first.
	prepareMax = 3 * time.Minute
	// probeHoldMax bounds a read under a probe hold, from when it has its
	// platform's lane: past it the hold ends and the read counts as one
	// that found no address.
	probeHoldMax = 60 * time.Second
	// tickWakeShare is how much of each probeTick the idle tick's wakes
	// may spend in the iOS lane: the tick's first wake always runs, and
	// each later one starts only while the time since the tick began,
	// plus the last wake's length, is within it.
	tickWakeShare = 20 * time.Second
	// wakeHoldMax bounds a wake's maintenance session, from when it has
	// the iOS lane, well under probeTick: a slower one is cut and counts
	// as a failed wake.
	wakeHoldMax = 30 * time.Second
	// adbReadTimeout bounds the Android address read's adb shell.
	adbReadTimeout = 5 * time.Second
	// lateMax is how long after its limit, or after its WebDriverAgent build
	// when that ended later, a cut session may still answer: past it, the
	// iPhone's driver does not start. It is over what the driver spends on its
	// start attempts (4 minutes).
	lateMax = 5 * time.Minute
)

// wakeBackoffMax is the most idle ticks that pass over an iPhone whose
// wakes keep failing or overrunning tickWakeShare: after the first such
// wake the next tick skips it, then 2, 4 and 8 ticks, then 10 each time,
// until a wake works.
const wakeBackoffMax = 10

// wakeBackoff is how many idle ticks skip an iPhone after failures wakes
// in a row failed or overran the share.
func wakeBackoff(failures int) int {
	skips := 1
	for i := 1; i < failures && skips < wakeBackoffMax; i++ {
		skips *= 2
	}
	return min(skips, wakeBackoffMax)
}

// noWiFiAddress is the reason a phone that answered has no address.
const noWiFiAddress = "no Wi-Fi IPv4 address; join the test network"

// noAppleTeam is the reason an iPhone has no address when config.json
// names no team to sign WebDriverAgent with (engine.wda).
const noAppleTeam = "Choose an Apple team in Settings → Apple to read this iPhone's address"

// reasonMax bounds a failed preparation's reason: the one line a listing
// shows. The whole error goes to the engine's log.
const reasonMax = 200

// prepState is one shared phone's preparation record.
type prepState struct {
	platform string
	state    string // daemon.PrepPreparing, PrepReady or PrepFailed
	step     string // while preparing: PrepStepWDA or PrepStepAddress; when failed: PrepStepWDA, or a restart's (restart.go)
	reason   string // failed: why WebDriverAgent did not work, or the phone; ready: why there is no address
	retryAt  time.Time
	address  *daemon.DeviceAddress
	readAt   time.Time
	guard    []string // readResult.guard of the last run
	// failed: destination says xcodebuild could not use the phone's
	// destination (destinationFailure), the failure USB recovery follows
	// (prepare_reenumerate.go); failedAt is when it failed.
	destination bool
	failedAt    time.Time
	// destFails are the preparations in a row that failed on the
	// destination, the first at destSince.
	destFails int
	destSince time.Time
	// running is true while a preparation or a read runs; probing while a
	// read holds the phone (held closes when the hold ends). onLane is set
	// once the run has its platform's lane, at laneAt: until then it waits
	// behind another phone's.
	running bool
	probing bool
	held    chan struct{}
	onLane  bool
	laneAt  time.Time
	// since is when the record entered its state (sinceLocked); heldSince
	// when its probe hold began.
	since     time.Time
	heldSince time.Time
	// gen counts runs: a run applies its result only while it is the
	// record's latest. cancel ends it.
	gen    int
	cancel context.CancelFunc
	// wakeQueued is true while a wake (queueWakeLocked) waits for the
	// iOS lane; wakeGen counts wakes queued, so a cancelled one that
	// gets the lane later does nothing.
	wakeQueued bool
	wakeGen    int
	// wakeFirst marks an iPhone an idle tick queued a wake for that the
	// tick's lane share ran out before: the next tick queues it first.
	wakeFirst bool
	// wakeFailures counts this iPhone's wakes in a row that failed or
	// overran tickWakeShare; wakeSkips is how many more idle ticks pass
	// over it before one queues its wake again (wakeBackoff). A wake that
	// works resets both.
	wakeFailures int
	wakeSkips    int
	// life ends with the record (endLife): a retry's session runs under it, and
	// not under its run, which ends before it. Set with the first retry.
	life    context.Context
	endLife context.CancelFunc
	// outlived counts this iPhone's sessions that were cut at their limit and
	// still run: its driver is starting. No idle tick starts another
	// meanwhile, which would only wait for it with the lane held.
	outlived int
	// unheard counts those of them whose answer the hub still waits for
	// (lateMax): a CoreDevice reset waits for them too.
	unheard int
	// early is what a cut session said before its run had recorded the cut,
	// for apply, or the wake under way, to take after it.
	early *readResult
	// cut is the reason the run that failed this record gave because it was cut
	// at its limit (errNoAnswer, or readCut); "" when it was not. What its
	// session then says is the phone's answer (cutFailure).
	cut string
	// retry is that the run under way prepares an iPhone whose driver did not
	// start, for a reason other than its destination, the last time.
	retry bool
}

// readResult is what one preparation or read found.
type readResult struct {
	address *daemon.DeviceAddress // nil: none
	reason  string                // why there is no address
	// guard are an Android phone's addresses on all its Wi-Fi interfaces,
	// the listed one among them: its runner answers on each.
	guard  []string
	wdaErr error // iOS: WebDriverAgent did not work
	// wakeErr is an iOS session's wake that failed (a passcode) or was
	// left out at its bound (daemon.WakeError), while WebDriverAgent
	// worked: the address it read stands.
	wakeErr error
	// untested says the result says nothing of whether WebDriverAgent works
	// on an iPhone: its session was cut at the time limit, or none ran for
	// want of a team. No destination failure, wedge, episode or want of a
	// CoreDevice reset ends on it (prepare_wedge.go).
	untested bool
	// adbErr is an Android phone whose adb call failed, with no address;
	// locked, one that waits for its first unlock (askUnlock).
	adbErr error
	locked bool
}

// preparer holds the hub's preparation records and runs them.
type preparer struct {
	s            *Server
	stale, retry time.Duration
	ctx          context.Context
	stop         context.CancelFunc
	runs         pending

	mu   sync.Mutex
	recs map[string]*prepState
	// faults is each iPhone's preparations still to fail with an injected
	// destination fault, and attachFaults each Apple device's attaches
	// (prepare_fault.go), in memory only; under mu.
	faults, attachFaults map[string]int
	// episodes are the iPhones' USB recovery episodes, by UDID; recovering
	// is set while a recovery runs on this worker, and lastRecovery is when
	// the last one started (prepare_reenumerate.go). Under mu.
	episodes     map[string]*usbEpisode
	recovering   bool
	lastRecovery time.Time
	// cd is the machine's CoreDevice reset (prepare_coredevice.go).
	cd cdState
	// last is each device's last answer, under mu; saveMu orders its
	// writes to prepared.json (prepare_state.go), and written, under it, is
	// what the last one wrote.
	last    map[string]savedPrep
	saveMu  sync.Mutex
	written []byte
	// lanes runs one phone at a time per platform.
	lanes map[string]*lane
	// lastWake is how long the last wake's maintenance session took: the
	// idle tick's lane share is checked with it before a wake starts.
	lastWake time.Duration

	// The reads, seams for tests: an iPhone's maintenance session and
	// /status, and the Android adb shell.
	iosStatus func(ctx context.Context, id string, attached func()) (map[string]any, error)
	adbShell  func(ctx context.Context, serial string) (string, error)
	// wdaTeam reports whether config.json names a team to sign
	// WebDriverAgent with (Server.WDATeam).
	wdaTeam func() bool
	// USB recovery's seams: whether the host can re-enumerate
	// (usbreenum.Supported), the re-enumeration (usbreenum.Reenumerate),
	// whether a screen capture is kept running for an iPhone
	// (Deps.KeptCapture), USB to itself for it (Deps.AloneOnUSB), and, when
	// set, a call made each time a due phone's check takes s.leaseMu.
	usbSupport   func() error
	reenumerate  func(ctx context.Context, udid string) (usbreenum.Result, error)
	keptCapture  func(udid string) bool
	aloneOnUSB   func(ctx context.Context, udid string) (release func())
	recoveryLock func()
	// resetCoreDevice restarts CoreDeviceService (prepare_coredevice.go).
	resetCoreDevice func(ctx context.Context) error

	// holds are the restarts that run, and phones what restarts a phone and
	// asks it about its lock (restart.go).
	holds  restartHolds
	phones *phonerestart.Runner
	// silent are the phones that do not answer, and reached the Android
	// phones whose shell worked since they were last asked for a sign of life
	// (unreachable.go). Under mu. scale divides the waits, in tests.
	silent  map[string]*silence
	reached map[string]bool
	scale   time.Duration
	// readPasscodes wakes the passcode reader (passcode.go).
	readPasscodes chan struct{}
}

func newPreparer(s *Server) *preparer {
	ctx, stop := context.WithCancel(context.Background())
	p := &preparer{s: s, stale: addressStale, retry: prepareRetry, ctx: ctx, stop: stop,
		recs: map[string]*prepState{}, lanes: map[string]*lane{"ios": {}, "android": {}},
		phones: phonerestart.New(phoneWays()), readPasscodes: make(chan struct{}, 1),
		silent: map[string]*silence{}, reached: map[string]bool{}, scale: recoveryScale()}
	if s.cfg.AddressStale > 0 {
		p.stale = s.cfg.AddressStale
	}
	if s.cfg.PrepareRetry > 0 {
		p.retry = s.cfg.PrepareRetry
	}
	p.last = p.readPrepared().Devices
	p.iosStatus = s.MaintenanceStatus
	p.adbShell = adbAddressShell
	p.wdaTeam = func() bool {
		team, _, ok := s.WDATeam()
		return ok && team != ""
	}
	p.usbSupport = func() error {
		_, err := usbreenum.Supported()
		return err
	}
	p.reenumerate = usbreenum.Reenumerate
	p.resetCoreDevice = coreDeviceResetter
	p.keptCapture = func(udid string) bool {
		return s.deps.KeptCapture != nil && s.deps.KeptCapture(udid)
	}
	p.aloneOnUSB = func(ctx context.Context, udid string) func() {
		if s.deps.AloneOnUSB == nil {
			return func() {}
		}
		return s.deps.AloneOnUSB(ctx, udid)
	}
	return p
}

func (p *preparer) now() time.Time { return p.s.leases.now() }

// preparable reports whether d is a phone the hub prepares when it shares
// it: a physical iPhone or Android phone, never a simulator, emulator,
// cloud device, TV, the computer device or a mock.
func (s *Server) preparable(d daemon.DeviceInfo) bool {
	if d.Provider != "" || daemon.IsComputer(d) || strings.HasPrefix(d.ID, daemon.AVDPrefix) || s.isMock(d.ID) {
		return false
	}
	switch d.Platform {
	case "ios":
		return d.Kind == "device"
	case "android":
		return d.Kind == "device" && !daemon.IsEmulatorSerial(d.ID)
	}
	return false
}

// mockProps is a mock's Address and Prep props; false for any other device.
func (s *Server) mockProps(id string) (daemon.MockProps, bool) {
	if s.deps.MockProps == nil {
		return daemon.MockProps{}, false
	}
	return s.deps.MockProps(id)
}

func (s *Server) isMock(id string) bool {
	_, ok := s.mockProps(id)
	return ok
}

// observe starts preparing each shared, ready phone in devs that has no
// record. complete says devs is the hub's whole listing: then a record
// whose phone is gone, not ready or no longer shared is dropped, so the
// phone is prepared again when it comes back, and a USB iPhone failing on
// its destination may be re-enumerated (considerRecovery).
func (p *preparer) observe(devs []daemon.DeviceInfo, complete bool) {
	p.observeFrom(time.Now(), devs, complete)
}

// observeFrom is observe for a listing that began at began, on the real clock.
func (p *preparer) observeFrom(began time.Time, devs []daemon.DeviceInfo, complete bool) {
	if complete {
		// A phone under a restart is there, as it was: its absence ends
		// nothing. Nor does its absence from a listing that began during
		// one that has ended since.
		p.s.noteRestartFacts(p.s.withAway(began, devs, false), true)
		devs = p.s.withAway(began, devs, true)
	} else {
		p.s.noteRestartFacts(devs, false)
	}
	present := map[string]bool{}
	unshared := map[string]bool{}
	listed := map[string]bool{}
	away := map[string]bool{}
	for _, h := range p.holds.since(began) {
		away[h.d.ID] = true // listed as it was, not as it is
	}
	for _, d := range devs {
		if (p.s.preparable(d) || p.s.appleHardware(d)) && !p.s.sharedInfo(d) {
			unshared[d.ID] = true
		}
		listed[d.ID] = true
		if !p.s.preparable(d) || !p.s.sharedInfo(d) {
			continue
		}
		if !d.Ready {
			present[d.ID] = complete && !away[d.ID] && p.followSilence(d)
			continue
		}
		present[d.ID] = true
		if complete && !away[d.ID] {
			p.listedAgain(d)
		}
		p.appear(d)
	}
	if !complete {
		return
	}
	p.mu.Lock()
	var gone []string
	for id := range p.recs {
		if !present[id] {
			gone = append(gone, id)
		}
	}
	for id := range unshared {
		p.unshareLocked(id)
	}
	p.cdRefreshLocked(p.now())
	p.mu.Unlock()
	for _, id := range gone {
		why := "is gone"
		if unshared[id] {
			why = "is no longer shared"
		}
		p.drop(id, why)
	}
	p.followAbsentSilences(listed)
	p.noteApple(devs)
	p.considerRecovery(devs)
	p.considerRestart(devs)
}

// appear records phone d, when it has no record, and prepares it. A phone
// already in use (a lease restored at hub start, a local attach) is not
// touched: its record starts from its last answer (inUseLocked).
// A phone under a USB recovery hold is recorded in state "" and left to
// the recovery, which prepares it when the hold ends; an iPhone that
// appears during a CoreDevice reset, to the reset.
func (p *preparer) appear(d daemon.DeviceInfo) {
	p.mu.Lock()
	_, recorded := p.recs[d.ID]
	p.mu.Unlock()
	if recorded {
		return
	}
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(d.ID)
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.recs[d.ID]; ok || p.holds.of(d.ID) != nil {
		return // recorded meanwhile, or its restart prepares it
	}
	rec := &prepState{platform: d.Platform}
	p.recs[d.ID] = rec
	if p.usbHeldLocked(d.ID) {
		logger.Info("prepare %s: listed again during its USB re-enumeration; the recovery prepares it", d.ID)
		return
	}
	if p.cd.resetting && d.Platform == "ios" {
		logger.Info("prepare %s: listed during the CoreDevice reset; the reset prepares it", d.ID)
		return
	}
	if !idle {
		p.inUseLocked(d.ID, rec, "it appeared")
		return
	}
	logger.Info("prepare %s: preparing the %s phone that appeared", d.ID, d.Platform)
	p.startLocked(d.ID, rec, false)
}

// shareChanged follows a config push: a phone that became shared is
// prepared, one no longer shared forgets its record and its want of a
// CoreDevice reset.
func (p *preparer) shareChanged(d daemon.DeviceInfo, shared bool) {
	if !shared {
		p.mu.Lock()
		p.unshareLocked(d.ID)
		p.cdRefreshLocked(p.now())
		p.mu.Unlock()
		p.drop(d.ID, "is no longer shared")
		return
	}
	p.mu.Lock()
	delete(p.cd.unshared, d.ID)
	p.mu.Unlock()
	if d.Ready && p.s.preparable(d) {
		p.appear(d)
	}
}

// unshareLocked ends the want of a CoreDevice reset of id, which is no longer
// shared: nothing prepares it after a reset. Its episode stays; a later
// failure once it is shared again wants the reset again. Its destination
// failure, its attach mark and the resets run for it are forgotten, so it
// leaves the wedge, and none is noted until it is shared again
// (prepare_wedge.go); a failure that was its last answer is forgotten too, so
// that what it answers while it is not followed is not contradicted. The
// caller holds p.mu and refreshes the reset's state.
func (p *preparer) unshareLocked(id string) {
	if ep := p.episodes[id]; ep != nil {
		ep.wantsReset = false
	}
	p.answersLocked(id)
	delete(p.cd.marks, id)
	delete(p.cd.usable, id)
	if p.cd.unshared == nil {
		p.cd.unshared = map[string]bool{}
	}
	p.cd.unshared[id] = true
	p.noteSuccessLocked(id)
	p.forgetAnswerLocked(id)
}

// drop forgets id's record, cancelling a run in flight and ending its hold.
// A dropped record alone does not end its phone's want of a CoreDevice
// reset: a phone listed not ready, or not listed again as its recovery
// ends, is back within its episode.
func (p *preparer) drop(id, why string) {
	p.mu.Lock()
	rec := p.recs[id]
	if rec == nil {
		p.mu.Unlock()
		return
	}
	delete(p.recs, id)
	rec.gen++
	if rec.cancel != nil {
		rec.cancel()
	}
	rec.end()
	p.endHoldLocked(rec)
	p.cdRefreshLocked(p.now())
	p.mu.Unlock()
	logger.Info("prepare %s: %s; its preparation record is dropped", id, why)
}

// end cancels what still runs for a record that is dropped: the session of a
// retry that has left the lane. The caller holds p.mu.
func (rec *prepState) end() {
	if rec.endLife != nil {
		rec.endLife()
	}
}

// startLocked runs preparation on id: preparing, from WebDriverAgent on
// an iPhone. probe makes it a read under the hold the caller took. The
// caller holds p.mu.
func (p *preparer) startLocked(id string, rec *prepState, probe bool) {
	r := p.beginLocked(id, rec, probe)
	go r.run()
}

// prepRun is one preparation or read begun on a record, to run.
type prepRun struct {
	p      *preparer
	id     string
	rec    *prepState
	gen    int
	ctx    context.Context
	cancel context.CancelFunc
	probe  bool
}

func (r prepRun) run() { r.p.run(r.id, r.rec, r.gen, r.ctx, r.cancel, r.probe) }

// beginLocked is startLocked without the run's start: the record is
// preparing (or, with probe, read) and running, and the returned run is
// counted in p.runs; the caller runs it. The caller holds p.mu.
func (p *preparer) beginLocked(id string, rec *prepState, probe bool) prepRun {
	rec.retry = !probe && rec.platform == "ios" && rec.state == daemon.PrepFailed && !rec.destination
	if !probe {
		setSince(rec, daemon.PrepPreparing, p.now())
		rec.state, rec.step, rec.reason, rec.retryAt = daemon.PrepPreparing, daemon.PrepStepAddress, "", time.Time{}
		if rec.platform == "ios" {
			rec.step = daemon.PrepStepWDA
		}
	}
	rec.gen++
	rec.running, rec.onLane, rec.laneAt, rec.early, rec.cut = true, false, time.Time{}, nil, ""
	ctx, cancel := context.WithCancel(p.ctx)
	rec.cancel = cancel
	p.runs.add()
	return prepRun{p: p, id: id, rec: rec, gen: rec.gen, ctx: ctx, cancel: cancel, probe: probe}
}

// run prepares or reads id, one phone at a time per platform, and applies
// the result when the run is still the record's latest. Its bound
// (prepareMax, or probeHoldMax for a read and for the retry of an iPhone
// whose driver did not start) starts once it has the lane, so
// waiting behind another phone's preparation never uses it up, and so
// does a reservation's wait for it (reservationHold). A run whose record
// was dropped or run again meanwhile does nothing.
func (p *preparer) run(id string, rec *prepState, gen int, ctx context.Context, cancel context.CancelFunc, probe bool) {
	defer p.runs.done()
	defer cancel()
	if !p.enterLane(ctx, id, rec) {
		return
	}
	defer p.lanes[rec.platform].Unlock()
	p.mu.Lock()
	if p.recs[id] != rec || rec.gen != gen {
		p.mu.Unlock()
		return
	}
	rec.onLane, rec.laneAt = true, p.now()
	retry := rec.retry
	if retry && rec.life == nil {
		rec.life, rec.endLife = context.WithCancel(p.ctx)
	}
	life := rec.life
	p.mu.Unlock()
	limit := prepareMax
	what := "preparation"
	if probe {
		limit, what = probeHoldMax, "address read"
	}
	if retry {
		limit = probeHoldMax
	}
	ctx, stop := context.WithTimeout(ctx, limit)
	defer stop()
	session, end := ctx, context.CancelFunc(func() {})
	if retry {
		// Its start attempts may take minutes again, and the other iPhones do
		// not wait for them: it leaves the lane at a read's limit, and its
		// session goes on to a preparation's, by itself, or until the record is
		// dropped. The phone stays failed meanwhile, so nobody leases it, until
		// late has the session's answer.
		session, end = context.WithTimeout(life, prepareMax)
	}
	logger.Info("prepare %s: %s starts", id, what)
	res := p.readIn(ctx, session, end, id, rec.platform, probe, func() {
		p.mu.Lock()
		if rec.gen == gen && rec.state == daemon.PrepPreparing {
			rec.step = daemon.PrepStepAddress
		}
		p.mu.Unlock()
	}, func(res readResult) { p.late(id, rec, false, res) })
	if p.apply(id, rec, gen, res) {
		p.persist()
	}
}

// apply records run gen's result on rec, ending its hold, when the run is
// still the record's latest and the hub is not stopping; true then.
func (p *preparer) apply(id string, rec *prepState, gen int, res readResult) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.recs[id] != rec || rec.gen != gen {
		return false // dropped or run again meanwhile
	}
	rec.running, rec.cancel, rec.onLane = false, nil, false
	if early := rec.early; early != nil && res.untested {
		defer p.lateLocked(id, rec, false, *early) // after the hold's end: a held phone is not failed
	}
	defer p.endHoldLocked(rec)
	if p.ctx.Err() != nil {
		return false // the hub stops: nothing is learnt from a cancelled read
	}
	now := p.now()
	rec.guard = res.guard
	rec.destination, rec.failedAt = false, time.Time{}
	if rec.platform == "android" && res.adbErr == nil {
		p.reachedLocked(id)
	}
	if !res.untested && (res.wdaErr == nil || !destinationFailure(res.wdaErr.Error())) {
		rec.destFails = 0
	}
	if p.markedLocked(id) {
		// Marked while it had no record: the record says from here on
		// whether the phone works, and what recovers it.
		delete(p.cd.marks, id)
		logger.Info("prepare %s: prepared again; its attach mark is cleared", id)
	}
	last, answered := p.last[id]
	switch {
	case res.locked:
		p.failUnlockLocked(id, rec, now)
	case res.adbErr != nil && (p.holds.of(id) != nil || p.s.restarts.of(id).AwaitsUnlock || p.unreachableLocked(id)):
		// It does not answer after its restart, or still does not: ready
		// without an address would call it leasable.
		p.failPhoneLocked(id, rec, daemon.PrepStepConnection, oneLineReason(res.reason), now)
	case res.wdaErr != nil:
		// The whole text is classified: the one line may hold another error.
		dest := destinationFailure(res.wdaErr.Error())
		setSince(rec, daemon.PrepFailed, now)
		rec.state, rec.step, rec.reason, rec.retryAt, rec.address = daemon.PrepFailed, daemon.PrepStepWDA, oneLineReason(res.wdaErr.Error()), p.failedRetryLocked(id, now, dest), nil
		rec.destination, rec.failedAt = dest, now
		if dest {
			if rec.destFails == 0 {
				rec.destSince = now
			}
			rec.destFails++
			if ep := p.episodes[id]; ep != nil {
				ep.failedAfterReset = ep.resets > 0
			}
		}
		if ep := p.episodes[id]; ep != nil && (ep.attempts >= usbAttemptsMax || ep.notUSB) && !ep.inFlight && !res.untested {
			// Only a destination failure wants the reset: a locked or
			// untrusted phone, or one with Developer Mode off, is not
			// one a restart of CoreDeviceService can fix. A phone on the
			// network only wants it at once: no re-enumeration reaches it.
			ep.wantsReset = dest
		}
		// The same holds for the wedge: a destination failure counts
		// toward it, any other ends the phone's part in it. A session cut at
		// its limit is neither.
		switch {
		case dest:
			p.noteDestFailLocked(id, now)
		case !res.untested:
			p.restartCannotFixLocked(id, rec.reason, now)
		}
		logger.Warn("prepare %s: failed: WebDriverAgent does not work: %s; retried at %s", id, res.wdaErr.Error(), rec.retryAt.UTC().Format(time.RFC3339))
	case res.address != nil:
		setSince(rec, daemon.PrepReady, now)
		rec.state, rec.step, rec.reason, rec.retryAt = daemon.PrepReady, "", "", time.Time{}
		rec.address, rec.readAt = res.address, now
		rec.address.ReadAt = now.UTC().Format(time.RFC3339)
		p.readyLocked(id)
		p.noteSuccessLocked(id)
		logger.Info("prepare %s: ready, address %s%s (%s)", id, res.address.IPv4, macNote(res.address.MAC), res.address.Source)
	case res.untested && rec.platform == "ios" && answered && last.State != daemon.PrepReady && p.wdaTeam():
		// A read cut at its limit says nothing, so the failure before it
		// stands; one that was forgotten has no reason but the read's.
		reason := last.Reason
		if reason == "" {
			reason = res.reason
		}
		p.failRecordLocked(id, rec, reason, last.Destination, now, p.failedRetryLocked(id, now, last.Destination))
		rec.address = nil
	default:
		// A stale address could name another device: none is kept. An
		// iPhone nothing was tested on is ready all the same (leasable, its
		// next attach deciding), but its episode and its noted failure stay.
		setSince(rec, daemon.PrepReady, now)
		rec.state, rec.step, rec.reason, rec.retryAt, rec.address = daemon.PrepReady, "", res.reason, now.Add(p.addressRetry(id, res, now)), nil
		if !res.untested {
			p.readyLocked(id)
			p.noteSuccessLocked(id)
		} else if ep := p.episodes[id]; ep != nil {
			// A ready phone wants no reset, nor does it once its record is
			// dropped; its attempts count when it fails again.
			ep.wantsReset = false
		}
		logger.Info("prepare %s: ready without an address: %s; read again at %s", id, res.reason, rec.retryAt.UTC().Format(time.RFC3339))
	}
	if res.untested && rec.state == daemon.PrepFailed {
		rec.cut = res.reason
		if res.wdaErr != nil {
			rec.cut = res.wdaErr.Error()
		}
	}
	p.answerLocked(id, rec)
	p.cdRefreshLocked(now)
	if p.readyFactsLocked(id, rec) || res.locked {
		p.s.saveFacts()
	}
	p.passcodesSoon()
	return true
}

// setSince moves rec.since to now when rec goes to state from a state on
// the other side of ready: preparing and failed are one spell of not being
// ready, so a retry that fails again keeps when it began.
func setSince(rec *prepState, state string, now time.Time) {
	if rec.since.IsZero() || (rec.state == daemon.PrepReady) != (state == daemon.PrepReady) {
		rec.since = now
	}
}

// oneLineReason is the line of a WebDriverAgent failure a listing shows:
// the ineligible destination's reason a person must see to
// (unfixableReason), else xcodebuild's missing-team line, else its first
// "error:" line, else the first line, at most reasonMax characters.
func oneLineReason(msg string) string {
	lines := strings.Split(strings.TrimSpace(msg), "\n")
	pick := unfixableReason(msg)
	if pick == "" {
		for _, l := range lines {
			if strings.Contains(l, "requires a development team") {
				pick = l
				break
			}
		}
	}
	if pick == "" {
		for _, l := range lines {
			if strings.Contains(l, "error:") {
				pick = l
				break
			}
		}
	}
	if pick == "" {
		pick = lines[0]
	}
	pick = strings.TrimSpace(pick)
	if i := strings.Index(pick, "error:"); i >= 0 && i+len("error:") < len(pick) {
		pick = strings.TrimSpace(pick[i+len("error:"):])
	}
	if r := []rune(pick); len(r) > reasonMax {
		pick = strings.TrimSpace(string(r[:reasonMax-1])) + "…"
	}
	return pick
}

func macNote(mac string) string {
	if mac == "" {
		return ""
	}
	return " mac " + mac
}

// endHoldLocked ends rec's probe hold, if it has one. The caller holds p.mu.
func (p *preparer) endHoldLocked(rec *prepState) {
	if rec.probing {
		rec.probing = false
		close(rec.held)
	}
}

// read runs one preparation or address read on id, within ctx: a read that
// outlives it (a driver start that cannot be cancelled) is left to finish
// alone. A preparation's counts as a WebDriverAgent that does not answer
// on an iPhone; a probe's (a re-read under a hold), and any on Android, as
// a read that found no address, retried at PREPARE_RETRY: a slow session
// never makes a working iPhone failed. Either is untested: it says nothing
// of the iPhone, unless its session failed on its destination, whose own
// words count even past the limit, as do a driver start's. A cut iPhone
// session's own answer goes to late when it comes (outlive): xcodebuild takes
// 62 seconds to say that it cannot find the phone, more than a read has. An
// iPhone's preparation with a fault armed (prepare_fault.go) spends one and
// fails with it, starting no session.
func (p *preparer) read(ctx context.Context, id, platform string, probe bool, attached func(), late func(readResult)) readResult {
	return p.readIn(ctx, ctx, func() {}, id, platform, probe, attached, late)
}

// readIn is read whose session runs under a context of its own, which may
// outlast ctx's limit: a driver that starts after ctx has ended is kept, and
// works, as long as session has not. end releases session: as the session
// ends, or at once when ctx is cancelled, not run out.
func (p *preparer) readIn(ctx, session context.Context, end context.CancelFunc, id, platform string, probe bool, attached func(), late func(readResult)) readResult {
	if platform == "ios" && !probe {
		if left, ok := p.takeFault(id); ok {
			logger.Warn("prepare %s: injected destination fault (%d left)", id, left)
			end()
			return injectedFault()
		}
	}
	done := make(chan readResult, 1)
	go func() {
		defer end()
		if platform == "ios" {
			done <- p.readIOS(session, id, attached)
			return
		}
		done <- p.readAndroid(session, id)
	}()
	var res readResult
	select {
	case res = <-done:
	case <-ctx.Done():
		if errors.Is(ctx.Err(), context.Canceled) {
			end()
		}
		select {
		case res = <-done: // it ended as its limit came
		default:
			if platform == "ios" {
				p.outlive(id, done, late)
			}
			return cutRead(platform, probe)
		}
	}
	if platform == "ios" && ctx.Err() != nil && res.wdaErr != nil && !startFailure(res.wdaErr) {
		return cutRead(platform, probe) // the limit ended the session
	}
	return res
}

// outlive waits, beside the hub's other work, for the answer of iPhone id's
// session that was cut at its limit and still runs, and gives it to late. One
// that has not come after lateMax (lateLeft) is a driver that does not start; the session
// counts as running (prepState.outlived) until it does end.
func (p *preparer) outlive(id string, done <-chan readResult, late func(readResult)) {
	p.mu.Lock()
	rec := p.recs[id]
	if rec != nil {
		rec.outlived++
		rec.unheard++
	}
	p.mu.Unlock()
	heard := func(res readResult) {
		late(res)
		if rec != nil {
			p.mu.Lock()
			rec.unheard--
			p.mu.Unlock()
		}
	}
	cut, most := time.Now(), lateMax
	go func() {
		t := time.NewTimer(most)
		defer t.Stop()
		answer := heard
		for ended := false; !ended; {
			select {
			case res := <-done:
				answer(res)
				ended = true
			case <-p.ctx.Done():
				return
			case <-t.C:
				if left := p.lateLeft(id, cut, most); left > 0 {
					t.Reset(left)
					continue
				}
				heard(readResult{wdaErr: &daemon.DriverStartError{Err: errNoAnswer}})
				answer = late
			}
		}
		if rec != nil {
			p.mu.Lock()
			rec.outlived--
			p.mu.Unlock()
		}
	}()
}

// lateLeft is how long iPhone id's session, cut at cut, may still take to
// answer, of most: building WebDriverAgent, and waiting for another phone's
// build, takes minutes and is no start of the driver.
func (p *preparer) lateLeft(id string, cut time.Time, most time.Duration) time.Duration {
	if p.s.deps.DriverBuild == nil {
		return 0
	}
	building, ended := p.s.deps.DriverBuild(id)
	if building {
		return most
	}
	if ended.Before(cut) {
		return 0
	}
	return most - time.Since(ended)
}

// late takes what iPhone id's session said after the hub had cut it, while rec
// is still its record: a session that worked, or whose driver did not start, is
// an answer as an attach's is (attachWorkedLocked, startFailedLocked), and a
// wake's failure as a wake's is (wakeFailedLocked); but no read can follow a
// wake that still runs at lateMax, so that one fails the phone by itself. Any other end says nothing:
// a driver that started after its session's limit is discarded, with no
// answer. Nor does one that comes during a USB recovery, a restart or a CoreDevice
// reset, whose own preparation follows, or one of a phone that no longer answers,
// which is from before. One that works late had
// attached before its limit, or is a failed iPhone's retry, whose session
// outlasts its limit in the lane (run). Sessions on one phone run one after another,
// so no newer session has answered before it.
func (p *preparer) late(id string, rec *prepState, wake bool, res readResult) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if rec.running && !wake {
		rec.early = &res // its run records the cut first, or a wake ends first
		return
	}
	p.lateLocked(id, rec, wake, res)
}

// lateLocked is late for a caller that holds p.mu.
func (p *preparer) lateLocked(id string, rec *prepState, wake bool, res readResult) {
	if p.ctx.Err() != nil || p.recs[id] != rec || p.usbHeldLocked(id) || p.holds.of(id) != nil || p.unreachableLocked(id) || p.cd.resetting || res.untested {
		return
	}
	now := p.now()
	switch {
	case res.wdaErr == nil:
		p.attachWorkedLocked(id, now)
		if res.address != nil && rec.state == daemon.PrepReady {
			rec.address, rec.readAt, rec.reason, rec.retryAt = res.address, now, "", time.Time{}
			rec.address.ReadAt = now.UTC().Format(time.RFC3339)
			p.answerLocked(id, rec)
			p.persistLater()
		}
	case !startFailure(res.wdaErr) && (wake || rec.state != daemon.PrepFailed || sessionCancelled(res.wdaErr)):
		return
	default:
		msg := res.wdaErr.Error()
		logger.Warn("prepare %s: its session, cut at its limit, has failed: %s", id, msg)
		if wake && !errors.Is(res.wdaErr, errNoAnswer) {
			p.wakeFailedLocked(id, rec, msg, now)
		} else {
			p.startFailedLocked(id, msg, now)
		}
	}
	p.cdRefreshLocked(now)
}

// sessionCancelled reports whether err is a session that was ended, or whose
// driver was discarded, and not one that failed on its phone.
func sessionCancelled(err error) bool {
	var de *daemon.Error
	return errors.As(err, &de) && de.Code != daemon.CodeDeviceError || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}

// startFailure reports whether err is a driver that did not start: on its
// destination, or in its start attempts (daemon.DriverStartError). Nothing
// cancels a start, so this is the phone's answer, whenever it comes.
func startFailure(err error) bool {
	var start *daemon.DriverStartError
	return errors.As(err, &start) || destinationFailure(err.Error())
}

// errNoAnswer is a session that did not answer in the time it had.
var errNoAnswer = errors.New("WebDriverAgent did not answer in time")

// readCut is the reason a read that was cut at its limit found no address.
const readCut = "the address read did not finish in time"

// cutRead is the result of a preparation or read (probe) cut at its time
// limit.
func cutRead(platform string, probe bool) readResult {
	if platform == "ios" && !probe {
		return readResult{wdaErr: errNoAnswer, untested: true}
	}
	res := readResult{reason: readCut, untested: true}
	if platform == "android" {
		res.adbErr = errors.New(res.reason)
	}
	return res
}

// readIOS runs the maintenance session and reads ios.ip from /status;
// with no team to sign WebDriverAgent it runs none and finds no address. No
// MAC is read: lockdown's WiFiAddress is the hardware MAC, and with
// Private Wi-Fi Address on the gateway sees another.
func (p *preparer) readIOS(ctx context.Context, id string, attached func()) readResult {
	if !p.wdaTeam() {
		return readResult{reason: noAppleTeam, untested: true}
	}
	st, err := p.iosStatus(ctx, id, attached)
	var wakeErr *daemon.WakeError
	if errors.As(err, &wakeErr) && st != nil {
		err = nil
	} else {
		wakeErr = nil
	}
	if err != nil {
		return readResult{wdaErr: err}
	}
	res := readResult{reason: noWiFiAddress}
	if ip := statusIP(st); ip != "" {
		res = readResult{address: &daemon.DeviceAddress{IPv4: ip, Source: "wda"}}
	}
	if wakeErr != nil {
		res.wakeErr = wakeErr
	}
	return res
}

// statusIP is the IPv4 address in WebDriverAgent's /status answer
// (value.ios.ip), "" when it has none.
func statusIP(st map[string]any) string {
	v, _ := st["value"].(map[string]any)
	if v == nil {
		v = st
	}
	ios, _ := v["ios"].(map[string]any)
	ip, _ := ios["ip"].(string)
	if parsed := net.ParseIP(strings.TrimSpace(ip)); parsed != nil && parsed.To4() != nil {
		return parsed.To4().String()
	}
	return ""
}

// idleLocked reports whether a read may touch device id: nobody has it
// (unusedLocked) and no restart holds it. The caller holds s.leaseMu.
func (s *Server) idleLocked(id string) bool {
	return s.restartOf(id) == nil && s.unusedLocked(id)
}

// unusedLocked reports whether nobody has device id: no lease holds
// it, no teardown or boot reserves it, no session here has it attached or
// runs a step on it, and no other daemon owns it. The caller holds
// s.leaseMu.
func (s *Server) unusedLocked(id string) bool {
	s.leases.mu.Lock()
	busy := s.leases.byDevice[id] != nil || s.leases.reservedLocked(daemon.DeviceInfo{ID: id})
	s.leases.mu.Unlock()
	if busy {
		return false
	}
	if rec, ok := s.Registry().Record(id); ok && (rec.Attached || rec.Busy) {
		return false
	}
	return s.cfg.FindDeviceOwner(id) == nil
}

// addressRetry is how long after now phone id, whose reading res found no
// address, is read again.
func (p *preparer) addressRetry(id string, res readResult, now time.Time) time.Duration {
	if at := p.s.restarts.of(id).Restart.LastAt; res.untested || at.IsZero() || now.Sub(at) >= restartedFor {
		return p.retry
	}
	return min(p.retry, restartedRetry)
}

// dueLocked reports whether rec's phone is to be read at now: its address
// older than stale, or its retry time come (its address is missing, or an
// attach said that it does not work). The caller holds p.mu.
func (p *preparer) dueLocked(rec *prepState, now time.Time) bool {
	if rec.state != daemon.PrepReady || rec.running || rec.probing {
		return false
	}
	if rec.address != nil && !now.Before(rec.readAt.Add(p.stale)) {
		return true
	}
	return !rec.retryAt.IsZero() && !now.Before(rec.retryAt)
}

// retryDueLocked reports whether id's failed record rec is to be prepared
// again at now: its retry has come, nothing runs on it, it answers
// (unreachable.go), and no CoreDevice reset is due and about to run
// (cdHoldsLocked), which prepares it, and which its retries would keep waiting
// for the iOS lane. ended is the device whose lease ends now, which keeps no
// reset off, or "". The caller holds p.mu.
func (p *preparer) retryDueLocked(id string, rec *prepState, now time.Time, ended string) bool {
	return rec.state == daemon.PrepFailed && !rec.running && !p.unreachableLocked(id) && !now.Before(rec.retryAt) && !p.cdHoldsWithoutLocked(id, now, ended)
}

// againNote says for the log what a failed phone's retry does.
func againNote(rec *prepState) string {
	if rec.platform == "ios" {
		return "trying WebDriverAgent again"
	}
	return "preparing it again"
}

// takeHoldLocked puts rec under a probe hold: unavailable, and every lease
// request on it waits until the hold ends. The caller holds p.mu.
func (p *preparer) takeHoldLocked(rec *prepState) {
	rec.probing, rec.heldSince = true, p.now()
	rec.held = make(chan struct{})
}

// loopTick is probeTick, but in the tests, which tick by hand.
var loopTick = probeTick

// tick runs on probeTick: it finds the phones that appeared or went,
// starts a wanted CoreDevice reset when the machine is idle (nothing else
// runs then), then tries a failed iPhone again and reads each idle phone
// that is due.
func (p *preparer) tick() {
	began := time.Now()
	p.observeFrom(began, p.s.Registry().List(""), true)
	started := p.maybeReset()
	// A reset this tick started may have ended by now: the phones are its to
	// prepare all the same.
	if started || p.resettingNow() {
		return
	}
	now := p.now()
	p.mu.Lock()
	ids := make([]string, 0, len(p.recs))
	first := map[string]bool{}
	for id, rec := range p.recs {
		ids = append(ids, id)
		first[id] = rec.wakeFirst
	}
	p.mu.Unlock()
	// The iPhones the last tick's share did not reach go first.
	sort.Slice(ids, func(i, j int) bool {
		if first[ids[i]] != first[ids[j]] {
			return first[ids[i]]
		}
		return ids[i] < ids[j]
	})
	share := &wakeShare{}
	for _, id := range ids {
		p.tickOne(id, now, share)
	}
	if len(share.wakes) == 0 {
		return
	}
	// The tick's wakes run one after another, in the walk's order, from
	// when the walk is done: the share counts from the first one.
	p.runs.add()
	go func() {
		defer p.runs.done()
		share.start = time.Now()
		for _, w := range share.wakes {
			p.wake(w.id, w.rec, w.gen, share)
		}
	}()
}

// wakeShare is one idle tick's wakes, in order, and its lane share
// (tickWakeShare), counted from start.
type wakeShare struct {
	start time.Time
	wakes []queuedWake
	// ran counts the tick's wakes that started. The first always starts:
	// one slow wake (a WebDriverAgent reinstall, a read bounded only by
	// probeHoldMax) leaves lastWake over the share, and a check made
	// before any wake of the tick ran would then skip every tick's wakes
	// until a lease-end wake ran.
	ran int
}

// queuedWake is one wake an idle tick queued.
type queuedWake struct {
	id  string
	rec *prepState
	gen int
}

// tickOne retries or reads id when it is due and idle; any other idle
// prepared iPhone gets a wake queued, in the tick's lane share. A failed
// iPhone is not retried while a CoreDevice reset is due and about to run
// (retryDueLocked, cdOnlyWaitsLocked): the reset prepares it again. A phone
// locked while idle (a SpringBoard restart comes up locked) is so awake
// again within about a probeTick, and a lease grant adds no attach. A
// phone under a USB recovery hold is left to the recovery.
func (p *preparer) tickOne(id string, now time.Time, share *wakeShare) {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if rec == nil || !idle || p.usbHeldLocked(id) || p.cd.resetting || rec.outlived > 0 {
		return
	}
	switch {
	case rec.state == daemon.PrepReady && len(p.cd.blockedBy) == 0 && !p.cd.reserved && p.cdHoldsLocked(id, now):
		// A member of the wedge, by its wake: the reset that is about to run
		// prepares it, and a read or a wake would only keep the reset waiting.
		// While a lease keeps the reset off, a wake or read that works ends the
		// wedge, and its drain, instead.
	case rec.state == daemon.PrepFailed && rec.platform == "ios" && p.cdOnlyWaitsLocked(now):
		// Nor may the retry of a phone that does not want the reset.
	case p.retryDueLocked(id, rec, now, ""):
		logger.Info("prepare %s: %s", id, againNote(rec))
		p.startLocked(id, rec, false)
	case p.dueLocked(rec, now):
		logger.Info("prepare %s: reading its address again under a probe hold", id)
		p.takeHoldLocked(rec)
		p.startLocked(id, rec, true)
	case rec.wakeSkips > 0:
		// Its last wakes failed or ran long: it waits a few ticks, so a
		// phone whose WebDriverAgent hangs does not hold the lane each tick.
		rec.wakeSkips--
	default:
		p.queueWakeLocked(id, rec, "the idle tick", share)
	}
}

// loop ticks until ctx ends: at once (the phones present at hub start),
// then every probeTick.
func (p *preparer) loop(ctx context.Context) {
	go p.watchUnlocks(ctx)
	go p.watchPasscodes(ctx)
	go p.watchAnswers(ctx)
	t := time.NewTicker(loopTick)
	defer t.Stop()
	for {
		p.tick()
		p.passcodesSoon()
		select {
		case <-ctx.Done():
			return
		case <-p.ctx.Done():
			return
		case <-t.C:
		}
	}
}

// shutdown cancels every run, ending their holds, and waits for them at
// most d.
func (p *preparer) shutdown(d time.Duration) {
	p.stop()
	p.mu.Lock()
	for _, rec := range p.recs {
		p.endHoldLocked(rec)
	}
	p.mu.Unlock()
	if !p.runs.wait(d) {
		logger.Warn("prepare: reads still run after %v; stopping beside them", d)
	}
}

// teardownHold is the lease teardown's look at device id, with
// s.leaseMu held, as a lease on it ends. A phone that is ready though its
// last answer was a failure (a wake's, an attach's during a run), or is not
// known, goes under a probe hold at once, so it is never published available
// before the read; one whose record is failed and whose retry has come is
// preparing at once, so a reservation that starts now waits for the result.
// The returned func, run once the teardown has detached the phone, does the
// read or the preparation and returns when it is done; its maintenance session
// also wakes the screen. That is all at an end such as a failed attach's. At a
// release or an expiry (used) a phone whose address is due is read too, and
// any other prepared iPhone gets a wake: the returned func, run once the
// teardown is done (torn closes), queues it (queueWake), and the hold is
// taken only when the wake has the iOS lane. nil when there is nothing to do,
// or when a USB recovery or a restart holds the phone, which prepares it.
func (p *preparer) teardownHold(id string, torn <-chan struct{}, used bool) (read func()) {
	now := p.now()
	ended := id
	if p.s.reservedSoon(id, now) != nil {
		ended = "" // its next holder keeps the reset off, as its lease did
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if rec == nil || p.usbHeldLocked(id) || p.holds.of(id) != nil {
		return nil
	}
	if p.retryDueLocked(id, rec, now, ended) && !p.cd.resetting && p.ctx.Err() == nil {
		logger.Info("prepare %s: its lease ended; %s before the phone is free", id, againNote(rec))
		return p.beginLocked(id, rec, false).run
	}
	last := p.last[id].State
	failed := p.wakeableLocked(rec) && last == daemon.PrepFailed && !rec.running && !rec.probing
	if !failed && !(p.dueLocked(rec, now) && (used || last != daemon.PrepReady)) {
		if !used || !p.wakeableLocked(rec) {
			return nil
		}
		return func() {
			// Counted as part of the teardown (this runs on its counted
			// goroutine), so whoever waits for the teardowns finds the
			// wake queued, and counted in p.runs.
			p.s.teardowns.add()
			go func() {
				defer p.s.teardowns.done()
				<-torn
				p.queueWake(id, "the lease ended")
			}()
		}
	}
	p.takeHoldLocked(rec)
	logger.Info("prepare %s: its address is read before the phone is free again", id)
	return func() {
		p.mu.Lock()
		if p.recs[id] != rec || !rec.probing {
			p.mu.Unlock()
			return // dropped, or the hub stopped
		}
		held := rec.held
		p.startLocked(id, rec, true)
		p.mu.Unlock()
		<-held
	}
}

// wakeableLocked reports whether the hub wakes rec's phone: a prepared
// iPhone (the preparer prepares only physical iPhones and Android
// phones) that is ready, with a team to sign WebDriverAgent with. The
// caller holds p.mu.
func (p *preparer) wakeableLocked(rec *prepState) bool {
	return rec.platform == "ios" && rec.state == daemon.PrepReady && p.wdaTeam()
}

// queueWake queues a wake of iPhone id: a maintenance session (which
// wakes the screen, daemon.MaintenanceStatus) once it has the iOS lane.
// Nothing is held while it waits: the probe hold is taken when it has the
// lane, and a lease request meanwhile cancels it (cancelWake). False when
// it was not queued: no record, not wakeable, a wake already queued, or a
// preparation or read already running on the phone.
func (p *preparer) queueWake(id, why string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.queueWakeLocked(id, p.recs[id], why, nil)
}

// queueWakeLocked is queueWake on rec, with share the idle tick's lane
// share (nil for a lease end's wake, which has none). The caller holds
// p.mu.
func (p *preparer) queueWakeLocked(id string, rec *prepState, why string, share *wakeShare) bool {
	if rec == nil || !p.wakeableLocked(rec) || rec.wakeQueued || rec.running || rec.probing || p.cd.resetting || p.ctx.Err() != nil {
		return false
	}
	rec.wakeQueued = true
	rec.wakeGen++
	if share != nil {
		share.wakes = append(share.wakes, queuedWake{id: id, rec: rec, gen: rec.wakeGen})
		return true
	}
	logger.Info("prepare %s: %s; a wake is queued", id, why)
	p.runs.add()
	go func(gen int) {
		defer p.runs.done()
		p.wake(id, rec, gen, nil)
	}(rec.wakeGen)
	return true
}

// cancelWake drops id's queued wake, if one still waits for the lane: a
// lease request takes the phone first, and the new holder's session wakes
// it. The caller holds s.leaseMu.
func (p *preparer) cancelWake(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if rec := p.recs[id]; rec != nil && rec.wakeQueued {
		rec.wakeQueued = false
		rec.wakeGen++
		logger.Info("prepare %s: a lease request cancels its queued wake", id)
	}
}

// wake runs queued wake wgen on id once it has the iOS lane: unless it was
// cancelled, the phone was leased, attached or started running or probing
// meanwhile, or (share, an idle tick's wake that is not the tick's first
// to run) the tick's lane share is spent, it takes the probe hold (a lease
// request waits for it) and runs a maintenance session bounded by
// wakeHoldMax. A tick's wake that the share stops is marked to go first
// at the next tick. The address it reads is kept only when it was due and
// the session worked; a wake cut at its limit leaves the record as it was (a due
// address stays due, for the tick's own read), and a failure makes it due at
// once (wakeFailedLocked). Only a wake that has still not ended lateMax after
// its limit makes an iPhone failed (late). A wake whose session or wake itself failed (a
// passcode), or that overran the share, sets the iPhone's back-off, which
// idle ticks count down before they wake it again; the address a session
// that worked read is kept all the same.
func (p *preparer) wake(id string, rec *prepState, wgen int, share *wakeShare) {
	lane := p.lanes["ios"]
	lane.Lock()
	defer lane.Unlock()
	s := p.s
	s.leaseMu.Lock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	if p.recs[id] != rec || rec.wakeGen != wgen || !rec.wakeQueued {
		p.mu.Unlock()
		s.leaseMu.Unlock()
		return // dropped, or cancelled by a lease request
	}
	rec.wakeQueued = false
	if share != nil {
		rec.wakeFirst = false
		if share.ran > 0 && time.Since(share.start)+p.lastWake > tickWakeShare {
			// The tick's share is spent: the next tick starts with it.
			rec.wakeFirst = true
			p.mu.Unlock()
			s.leaseMu.Unlock()
			logger.Info("prepare %s: the idle tick's wake share is spent; it is woken first at the next tick", id)
			return
		}
	}
	if !idle || rec.running || rec.probing || !p.wakeableLocked(rec) || p.ctx.Err() != nil {
		p.mu.Unlock()
		s.leaseMu.Unlock()
		logger.Info("prepare %s: its queued wake is skipped: the phone is in use", id)
		return
	}
	if share != nil {
		share.ran++
	}
	due := p.dueLocked(rec, p.now())
	p.takeHoldLocked(rec)
	rec.gen++
	gen := rec.gen
	rec.running, rec.early = true, nil
	ctx, cancel := context.WithTimeout(p.ctx, wakeHoldMax)
	defer cancel()
	rec.cancel = cancel
	p.mu.Unlock()
	s.leaseMu.Unlock()
	logger.Info("prepare %s: waking the screen under a probe hold", id)
	began := time.Now()
	res := p.read(ctx, id, "ios", true, func() {}, func(res readResult) { p.late(id, rec, true, res) })
	took := time.Since(began)
	p.mu.Lock()
	p.lastWake = took
	if p.recs[id] == rec {
		// A wake that failed in a session that worked (a passcode) backs
		// off as one whose session failed, and so does one cut at its limit.
		if res.wdaErr != nil || res.wakeErr != nil || res.untested || took > tickWakeShare {
			rec.wakeFailures++
			rec.wakeSkips = wakeBackoff(rec.wakeFailures)
			logger.Info("prepare %s: the idle tick skips its next %d wake(s)", id, rec.wakeSkips)
		} else {
			rec.wakeFailures, rec.wakeSkips = 0, 0
		}
		// The wake's session is an answer, though the record stays as it
		// was, and counts toward the CoreDevice wedge as a preparation's
		// does: a destination failure is noted, a session that worked clears
		// the note, one that failed for a reason a restart cannot fix ends
		// what an earlier failure left, and one cut at its limit says nothing.
		now := p.now()
		switch {
		case res.untested:
		case res.wdaErr == nil:
			p.noteSuccessLocked(id)
			if p.last[id].State != daemon.PrepReady {
				p.answerLocked(id, rec)
				p.persistLater()
			}
		default:
			p.wakeFailedLocked(id, rec, res.wdaErr.Error(), now)
		}
		p.cdRefreshLocked(now)
	}
	p.mu.Unlock()
	if res.wakeErr != nil {
		logger.Warn("prepare %s: the wake failed: %v", id, res.wakeErr)
	}
	if due && res.wdaErr == nil && !res.untested {
		if p.apply(id, rec, gen, res) {
			p.persist()
		}
		return
	}
	p.mu.Lock()
	if p.recs[id] == rec && rec.gen == gen {
		rec.running, rec.cancel = false, nil
		p.endHoldLocked(rec)
		if res.untested && rec.early != nil {
			p.lateLocked(id, rec, false, *rec.early) // an earlier session's, which this one did not follow
		}
	}
	p.mu.Unlock()
	if res.wdaErr != nil {
		logger.Warn("prepare %s: the wake's session failed: %v", id, res.wdaErr)
		return
	}
	switch {
	case res.untested:
		logger.Warn("prepare %s: the wake did not finish within %s", id, wakeHoldMax)
	case res.wakeErr == nil:
		logger.Info("prepare %s: the wake is done", id)
	}
}

// wakeFailedLocked follows a wake of iPhone id whose session failed with msg at
// now. It is the phone's last answer, and counts toward the CoreDevice wedge as
// a preparation's does. It does not take the phone out of the pool: a ready
// record is due at once, so the next idle tick reads it under a hold, and that
// read decides. The caller holds p.mu and refreshes the reset's state.
func (p *preparer) wakeFailedLocked(id string, rec *prepState, msg string, now time.Time) {
	dest := destinationFailure(msg)
	p.answerFailedLocked(id, oneLineReason(msg), dest, now)
	if dest {
		p.noteDestFailLocked(id, now)
	} else if unfixableReason(msg) != "" {
		p.restartCannotFixLocked(id, oneLineReason(msg), now)
	}
	if rec.state == daemon.PrepReady {
		rec.retryAt = now
	}
}

// addresses are the Wi-Fi addresses the phones' records hold, those their
// listings carry and an Android phone's others: netguard refuses them to a remote caller's browser
// and session JavaScript (Server.guardDeviceAddrs).
func (p *preparer) addresses() []net.IP {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []net.IP
	for _, rec := range p.recs {
		ips := rec.guard
		if rec.address != nil && !slices.Contains(ips, rec.address.IPv4) {
			ips = append(slices.Clone(ips), rec.address.IPv4)
		}
		for _, s := range ips {
			if ip := net.ParseIP(s); ip != nil {
				out = append(out, ip)
			}
		}
	}
	return out
}

// view is device id's prep and address for its listing, and whether
// preparation lets it be leased; ok is false for a device with no record.
// A phone under a USB recovery hold is preparing (webdriveragent), with no
// address, whatever its record holds: the recovery prepares it, so the
// listing, its Retry and a lease's 409 agree. So is an iPhone that
// appeared during a CoreDevice reset (state ""), which the reset prepares.
// A device with no record and an attach mark is failed (webdriveragent)
// since its attach failed, and not leasable.
func (p *preparer) view(id string) (prep *daemon.DevicePrep, addr *daemon.DeviceAddress, leasable, ok bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if rec == nil {
		if prep := p.markPrepLocked(id); prep != nil {
			// An Apple device whose attach failed on its destination.
			return prep, nil, false, true
		}
		if prep := p.leftForHandLocked(id); prep != nil {
			return prep, nil, false, true
		}
		return nil, nil, true, false
	}
	since := rfc3339(rec.since)
	if p.usbHeldLocked(id) || rec.state == "" && p.cd.resetting {
		return &daemon.DevicePrep{State: daemon.PrepPreparing, Step: daemon.PrepStepWDA, Since: since, Recovery: p.recoveryLocked(id)}, nil, false, true
	}
	prep = &daemon.DevicePrep{State: rec.state, Step: rec.step, Reason: rec.reason, Since: since, Recovery: p.recoveryLocked(id)}
	if rec.state != daemon.PrepReady {
		prep.NeedsHand = p.s.restarts.of(id).needsHand()
	}
	if !rec.retryAt.IsZero() && rec.state != daemon.PrepPreparing {
		prep.RetryAt = rec.retryAt.UTC().Format(time.RFC3339)
	}
	if rec.address != nil {
		a := *rec.address
		addr = &a
	}
	return prep, addr, rec.state == daemon.PrepReady && !rec.probing, true
}

// hold returns the channel that closes when id's probe hold ends; nil
// when it has none.
func (p *preparer) hold(id string) <-chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	if rec := p.recs[id]; rec != nil && rec.probing {
		return rec.held
	}
	return nil
}

// prepOf is the preparation state the lease gate applies to device id:
// its record's, or a mock's Prep prop. nil when it has none.
func (s *Server) prepOf(id string) (prep *daemon.DevicePrep, probing bool) {
	if s.prep == nil {
		return nil, false
	}
	if _, ok := s.mockProps(id); ok {
		prep, _, _ = s.prepFor(id)
		return prep, false
	}
	if prep, _ := s.prep.restartView(id); prep != nil {
		return prep, false
	}
	p, _, leasable, ok := s.prep.view(id)
	if !ok {
		return nil, false
	}
	return p, p.State == daemon.PrepReady && !leasable
}

// prepRefusal is the lease gate's answer for a device that preparation
// keeps from a lease: DEVICE_ERROR while it carries an attach mark, 409
// while it is restarting, re-enumerating on USB, preparing or failed (or, in the
// moment a read takes its hold, being read); nil otherwise.
func (s *Server) prepRefusal(id string) *daemon.Error {
	if e := s.restartRefusal(id); e != nil {
		return e
	}
	if s.prep != nil {
		if e := s.prep.markRefusal(id); e != nil {
			return e
		}
	}
	if e := s.usbHoldRefusal(id); e != nil {
		return e
	}
	prep, probing := s.prepOf(id)
	switch {
	case prep == nil:
		return nil
	case prep.State == daemon.PrepPreparing:
		return notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is preparing (%s; no lease holds it)", id, prep.Step), daemon.HeldByPreparation, prep.Since).
			WithDetails("prep", prep)
	case prep.State == daemon.PrepFailed:
		return notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is not ready (no lease holds it): %s", id, prep.Reason), daemon.HeldByPreparation, prep.Since).
			WithDetails("prep", prep)
	case probing:
		return s.probeRefusal(id)
	}
	return nil
}

// prepOrHolderRefusal is prepRefusal for a lease of d taken now, but a
// device that failed or is marked while a lease holds it (an attach under
// that lease failed) is refused as held by it, with the holder, as any leased
// device is: nothing prepares it before that ends. A reservation that starts
// later holds nothing yet, whatever window is asked for: the device is
// refused for its failure.
func (s *Server) prepOrHolderRefusal(d daemon.DeviceInfo) *daemon.Error {
	e := s.prepRefusal(d.ID)
	if e == nil {
		return nil
	}
	if prep, ok := e.Details["prep"].(*daemon.DevicePrep); ok && prep.State == daemon.PrepFailed {
		if ce := s.leases.conflict(d.ID, avdKey(d), time.Second); ce != nil {
			return ce
		}
	}
	return e
}

// probeRefusal is 409 for device id while a read of its address holds it.
func (s *Server) probeRefusal(id string) *daemon.Error {
	since := ""
	if s.prep != nil {
		since = rfc3339(s.prep.probeSince(id))
	}
	return notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is having its address read (no lease holds it); try again", id), daemon.HeldByProbe, since)
}

// notReadyErr adds what holds a device no lease holds to refusal e:
// details.heldBy, and details.since when known.
func notReadyErr(e *daemon.Error, heldBy, since string) *daemon.Error {
	e = e.WithDetails("heldBy", heldBy)
	if since != "" {
		e = e.WithDetails("since", since)
	}
	return e
}

// rfc3339 is t in UTC as RFC 3339; "" for the zero time.
func rfc3339(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// probeSince is when the probe hold on id began; zero when none holds it.
func (p *preparer) probeSince(id string) time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	if rec := p.recs[id]; rec != nil && rec.probing {
		return rec.heldSince
	}
	return time.Time{}
}

// usbHoldRefusal is 409 "is re-enumerating on USB" while a USB recovery
// holds device id, and nil otherwise. A lease by id and a Retry check it
// also when the registry does not list the id: the phone is off usbmux for
// part of the hold, and is not gone.
func (s *Server) usbHoldRefusal(id string) *daemon.Error {
	if s.prep == nil {
		return nil
	}
	since, held := s.prep.usbHeldSince(id)
	if !held {
		return nil
	}
	return usbHoldErr(id, since)
}

// usbHoldErr is 409 "is re-enumerating on USB" for device id, which a USB
// recovery has held since since.
func usbHoldErr(id string, since time.Time) *daemon.Error {
	return notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is re-enumerating on USB (no lease holds it)", id), daemon.HeldByUSBRecovery, rfc3339(since))
}

// usbHeldDevice is device id as the listing showed it when the USB
// recovery that holds it began, and whether one holds it: a reservation by
// id takes the phone while it is off usbmux for part of the hold.
func (s *Server) usbHeldDevice(id string) (daemon.DeviceInfo, bool) {
	if s.prep == nil {
		return daemon.DeviceInfo{}, false
	}
	return s.prep.heldDevice(id)
}

// annotatePrep sets d's prep and address, and keeps it unavailable while
// preparation does not let it be leased, or, for an Apple device, while
// its machine drains for a CoreDevice reset or runs one.
func (s *Server) annotatePrep(d *daemon.DeviceInfo) {
	var leasable bool
	d.Prep, d.Address, leasable = s.prepFor(d.ID)
	d.Available = d.Available && leasable && s.coreDeviceRefusal(*d) == nil
}

// ShapingPrep is device id's prep and address as its listing carries them
// (daemon.PrepSource): ApplyDeviceConfig reads them for an answer that was
// not annotated, to tell whether conditioner shaping can reach the phone.
func (s *Server) ShapingPrep(id string) (*daemon.DevicePrep, *daemon.DeviceAddress) {
	prep, addr, _ := s.prepFor(id)
	return prep, addr
}

// prepFor is device id's prep and address, a mock's from its props, and
// whether preparation lets it be leased; nil, nil, true for a device the
// hub does not prepare.
func (s *Server) prepFor(id string) (prep *daemon.DevicePrep, addr *daemon.DeviceAddress, leasable bool) {
	if s.prep == nil {
		return nil, nil, true
	}
	if m, ok := s.mockProps(id); ok {
		if m.Address != "" {
			addr = &daemon.DeviceAddress{IPv4: m.Address, Source: "mock", ReadAt: s.leases.now().UTC().Format(time.RFC3339)}
		}
		if prep := s.mockRestartPrep(id, m.Prep); prep != nil {
			return prep, addr, prep.State == daemon.PrepReady
		}
		return nil, addr, true
	}
	if prep, addr := s.prep.restartView(id); prep != nil {
		return prep, addr, false
	}
	prep, addr, leasable, ok := s.prep.view(id)
	if !ok {
		return nil, nil, true
	}
	return prep, addr, leasable
}

// lockOutsideHold takes s.leaseMu once device id has no probe hold: a
// lease request that arrives during a read waits for it, then goes on. It
// waits a quarter more than probeHoldMax in all, so a read that runs its
// whole bound at once still lets it go on; a hold still on then (a read
// queued behind another phone's preparation, a teardown held up by a stuck
// driver call) is left to the lease gate, whose prepRefusal answers 409.
func (s *Server) lockOutsideHold(id string) {
	deadline := time.NewTimer(probeHoldMax * 5 / 4)
	defer deadline.Stop()
	for {
		s.leaseMu.Lock()
		if s.prep == nil {
			return
		}
		held := s.prep.hold(id)
		if held == nil {
			return
		}
		s.leaseMu.Unlock()
		logger.Info("prepare %s: a lease request waits for its address read", id)
		select {
		case <-held:
		case <-deadline.C:
			s.leaseMu.Lock()
			return
		}
	}
}

// retryRuns reports whether failed iPhone id's retry may yet make the phone
// ready for a reservation that started at from, less than reservationPrepWait
// ago, or than the retry's own turn in the lane: it was cut at its limit in the
// lane and still runs, or it is due, for anything but its destination, and the
// next idle tick starts it.
func (p *preparer) retryRuns(id string, from, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if rec == nil || p.unreachableLocked(id) || now.Sub(latest(from, rec.laneAt)) >= reservationPrepWait {
		return false // an unreachable phone has no retry by the clock
	}
	return rec.retry && rec.outlived > 0 || !rec.destination && !now.Before(rec.retryAt)
}

// reservationHold is the sweeper's look at reservation e whose start has
// come: wait while a restart or a USB recovery holds its phone (listed or not, whatever
// its record), for up to usbRelistWait after a recovery that ended with the
// phone unlisted until a listing records it, while it is having its address
// read, or preparing: while its preparation waits behind another phone's
// for the lane, then up to reservationPrepWait from when the latest of the
// start, the preparation's lane and (an Apple device) the last CoreDevice
// reset's end came. A failed phone whose retry is due, or has left the lane and
// still runs, is waited for as one that is preparing. Fail at once on any other failed
// phone, and on one still preparing after the wait. A device nothing holds that still has a stale
// attachment waits too, and is added to staleStarts. The caller holds
// s.leaseMu and the lease table's lock.
func (s *Server) reservationHold(e *leaseEntry, now time.Time) (wait bool, fail string) {
	if s.prep != nil && (s.prep.holds.of(e.device) != nil || s.prep.usbHeld(e.device) || s.prep.awaitingRelist(e.device, now) || s.prep.cdBlocks(e.device)) {
		return true, ""
	}
	prep, probing := s.prepOf(e.device)
	from := e.starts
	if s.prep != nil && prep != nil && prep.State == daemon.PrepPreparing {
		queued, laneAt, resetEnd := s.prep.prepWait(e.device)
		if queued {
			return true, ""
		}
		from = latest(from, laneAt, resetEnd)
	}
	switch {
	case prep == nil:
	case prep.State == daemon.PrepFailed && s.prep != nil && s.prep.retryRuns(e.device, from, now):
		return true, ""
	case prep.State == daemon.PrepFailed:
		return false, fmt.Sprintf("device %s is not ready: %s", e.device, prep.Reason)
	case prep.State == daemon.PrepPreparing && now.Sub(from) >= reservationPrepWait:
		return false, fmt.Sprintf("device %s is preparing (%s)", e.device, prep.Step)
	case prep.State == daemon.PrepPreparing || probing:
		return true, ""
	}
	if stale, _ := s.attachmentLocked(e.device); stale != nil {
		stale.by = e.id
		s.staleStarts = append(s.staleStarts, stale)
		return true, ""
	}
	return false, ""
}

// handlePrepare serves POST /v1/devices/{id}/prepare: preparation again,
// at once, for an idle phone in any state, and for an idle device with an
// attach mark the mark's end (retryMark). A remote caller needs
// testDevices.manage. A phone in use or under a USB recovery hold is 409;
// a device the hub does not prepare, with no mark, is 400.
func (s *Server) handlePrepare(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if c := daemon.CallerFrom(r.Context()); c.Remote && !c.Principal.Has(daemon.PermTestDevicesManage) {
		e := daemon.Forbidden("preparing device %s needs %s", id, daemon.PermTestDevicesManage)
		s.LogForbidden(r, e)
		daemon.WriteError(w, e)
		return
	}
	notFound := daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id)
	if !s.sharedWith(r, id) {
		daemon.WriteError(w, notFound)
		return
	}
	if e := s.restartRefusal(id); e != nil {
		daemon.WriteError(w, e)
		return
	}
	d, listed := s.Registry().Lookup(id)
	if !listed {
		if e := s.offListRefusal(id); e != nil {
			daemon.WriteError(w, e)
			return
		}
		daemon.WriteError(w, notFound)
		return
	}
	if d.Ready && s.sharedInfo(d) {
		// A device marked by an attach that failed on its destination:
		// its Retry clears the mark, and its next attach decides.
		if handled, e := s.prep.retryMark(d, daemon.DescribeCaller(daemon.CallerFrom(r.Context()))); handled {
			if e != nil {
				daemon.WriteError(w, e)
				return
			}
			devs := []daemon.DeviceInfo{d}
			s.annotate(devs)
			present(devs)
			s.ApplyDeviceConfig(devs)
			daemon.WriteJSON(w, http.StatusOK, daemon.DeviceResult{Envelope: daemon.Envelope{OK: true}, Device: devs[0]})
			return
		}
	}
	if !d.Ready || !s.preparable(d) || !s.sharedInfo(d) {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "device %s is not prepared", id))
		return
	}
	if ok, e := s.prep.prepareAgain(d); !ok {
		if e == nil {
			e = s.runningRefusal(id)
		}
		daemon.WriteError(w, e)
		return
	}
	logger.Info("prepare %s: preparing again for %s", id, daemon.DescribeCaller(daemon.CallerFrom(r.Context())))
	devs := []daemon.DeviceInfo{d}
	s.annotate(devs)
	present(devs)
	s.ApplyDeviceConfig(devs)
	daemon.WriteJSON(w, http.StatusOK, daemon.DeviceResult{Envelope: daemon.Envelope{OK: true}, Device: devs[0]})
}

// prepareAgain prepares shared phone d again, unless it is in use, a USB
// recovery holds it, (an iPhone) a CoreDevice reset runs or a session that was
// cut still starts its driver, or a preparation
// or read runs on it; false then, with the refusal decided under the locks
// for all but the last (nil for a run, which runningRefusal describes).
func (p *preparer) prepareAgain(d daemon.DeviceInfo) (ok bool, refusal *daemon.Error) {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	if !s.idleLocked(d.ID) {
		return false, s.inUseRefusalLocked(d)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.usbHeldLocked(d.ID) {
		return false, usbHoldErr(d.ID, p.episodes[d.ID].heldSince)
	}
	if p.cd.resetting && d.Platform == "ios" {
		// Every preparable iOS device is Apple hardware.
		return false, p.cdRefusalLocked(d.ID)
	}
	rec := p.recs[d.ID]
	if rec == nil {
		rec = &prepState{platform: d.Platform}
		p.recs[d.ID] = rec
	}
	if rec.running || rec.probing {
		return false, nil
	}
	if rec.outlived > 0 {
		// A second session would only find the first one's attachment in its
		// way, and the phone would fail for that.
		e := daemon.Errorf(daemon.CodeDeviceInUse, "device %s is still starting WebDriverAgent (no lease holds it); try again in a minute", d.ID)
		since := ""
		if rec.state == daemon.PrepFailed {
			since = rfc3339(rec.since) // a ready record's is since when it is ready
		}
		return false, notReadyErr(e, daemon.HeldByPreparation, since)
	}
	p.startLocked(d.ID, rec, false)
	return true, nil
}

// inUseRefusalLocked is DEVICE_IN_USE for device d, which idleLocked found
// in use, saying what holds it as a lease's refusal does (details.heldBy):
// a restart, a lease (with its holder), a release, a boot, another daemon, or an
// attachment of another session. The caller holds s.leaseMu.
func (s *Server) inUseRefusalLocked(d daemon.DeviceInfo) *daemon.Error {
	if e := s.restartRefusal(d.ID); e != nil {
		return e
	}
	t := s.leases
	t.mu.Lock()
	var e *daemon.Error
	k := avdKey(d)
	switch {
	case t.byDevice[d.ID] != nil:
		e = overlapErr(d.ID, t.byDevice[d.ID])
	case t.ending[d.ID] || k != "" && t.ending[k]:
		e = beingReleasedErr(d.ID)
	case t.reservedLocked(d):
		e = daemon.Errorf(daemon.CodeDeviceInUse, "device %s is booting for another lease", d.ID).
			WithDetails("heldBy", daemon.HeldByBoot)
	}
	t.mu.Unlock()
	if e != nil {
		return e
	}
	if owner := s.cfg.FindDeviceOwner(d.ID); owner != nil {
		e = daemon.Errorf(daemon.CodeDeviceInUse, "device %s is attached to daemon %q (pid %d)", d.ID, owner.Name, owner.Info.PID)
		return e.WithDetails("heldBy", daemon.HeldByDaemon, "owner", owner.Name, "ownerPid", owner.Info.PID)
	}
	return daemon.Errorf(daemon.CodeDeviceInUse, "device %s is attached to another session", d.ID).
		WithDetails("heldBy", daemon.HeldByLease)
}

// runningRefusal is DEVICE_IN_USE for device id while a preparation or a
// read runs on it: "is preparing" (heldBy preparation) while its record is
// preparing, else "is having its address read" (probe-hold).
func (s *Server) runningRefusal(id string) *daemon.Error {
	if prep, _ := s.prepOf(id); prep != nil && prep.State == daemon.PrepPreparing {
		e := notReadyErr(daemon.Errorf(daemon.CodeDeviceInUse, "device %s is preparing (%s; no lease holds it)", id, prep.Step), daemon.HeldByPreparation, prep.Since)
		return e.WithDetails("prep", prep)
	}
	return s.probeRefusal(id)
}

// readRefusal is DEVICE_IN_USE for an address read of device id that
// found a preparation or another read running on it. On a leased phone it
// names the lease (heldBy lease, with the holder), as any refusal of a
// leased device does; on a preparing phone, or one a probe hold holds, it
// is runningRefusal's; else another address read runs (probe-hold).
func (s *Server) readRefusal(id string) *daemon.Error {
	if e := s.restartRefusal(id); e != nil {
		return e
	}
	t := s.leases
	t.mu.Lock()
	var e *daemon.Error
	if l := t.byDevice[id]; l != nil {
		e = overlapErr(id, l)
	}
	t.mu.Unlock()
	if e != nil {
		return e
	}
	if prep, _ := s.prepOf(id); prep != nil && prep.State == daemon.PrepPreparing || !s.prep.probeSince(id).IsZero() {
		return s.runningRefusal(id)
	}
	return daemon.Errorf(daemon.CodeDeviceInUse, "device %s is having its address read by another request; try again", id).
		WithDetails("heldBy", daemon.HeldByProbe)
}

// handleReadAddress serves POST /v1/devices/{id}/address: an Android
// phone's Wi-Fi address and MAC read again now, with one adb shell and no
// session, also while it is leased, and answers the device. masond's
// conditioner relay calls it at each setTrafficShape, so a phone that
// joined another network mid-lease is never shaped at its old address.
// Only the admin socket may (403 on the front socket); an iPhone is 400,
// its address being read only while it is idle (a WebDriverAgent
// session); a preparation or read already running on the phone is 409
// (readRefusal).
func (s *Server) handleReadAddress(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if c := daemon.CallerFrom(r.Context()); c.Remote {
		e := daemon.Forbidden("reading device %s's address now is for its node's masond", id)
		s.LogForbidden(r, e)
		daemon.WriteError(w, e)
		return
	}
	d, listed := s.Registry().Lookup(id)
	if !listed {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id))
		return
	}
	if !d.Ready || !s.preparable(d) || !s.sharedInfo(d) {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "device %s is not prepared", id))
		return
	}
	if d.Platform != "android" {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage, "device %s's address is read again only on Android; an iPhone's is read while it is idle", id))
		return
	}
	if !s.prep.readNow(r.Context(), d) {
		daemon.WriteError(w, s.readRefusal(id))
		return
	}
	devs := []daemon.DeviceInfo{d}
	s.annotate(devs)
	present(devs)
	s.ApplyDeviceConfig(devs)
	daemon.WriteJSON(w, http.StatusOK, daemon.DeviceResult{Envelope: daemon.Envelope{OK: true}, Device: devs[0]})
}

// readNow reads Android phone d's address now and records it as a read
// does: a read that finds none clears the old address. It runs beside a
// lease (one adb shell, no session); false when a preparation or read
// already runs on the phone, or a restart holds it.
func (p *preparer) readNow(ctx context.Context, d daemon.DeviceInfo) bool {
	p.mu.Lock()
	if p.holds.of(d.ID) != nil {
		p.mu.Unlock()
		return false
	}
	rec := p.recs[d.ID]
	if rec == nil {
		rec = &prepState{platform: d.Platform, state: daemon.PrepReady}
		p.recs[d.ID] = rec
	}
	if rec.running || rec.probing {
		p.mu.Unlock()
		return false
	}
	rec.gen++
	gen := rec.gen
	rec.running = true
	p.runs.add()
	p.mu.Unlock()
	defer p.runs.done()
	logger.Info("prepare %s: reading its address now", d.ID)
	res := p.readAndroid(ctx, d.ID)
	if p.apply(d.ID, rec, gen, res) {
		p.persist()
	}
	return true
}
