package procmem

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture/coredevice"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// The device's instruments service, which Xcode's Activity Monitor reads
// too: sysmontap streams the process table, deviceinfo says which app a
// process is. Neither touches the processes.
const (
	instrumentsService = "com.apple.instruments.dtservicehub"
	sysmonService      = "com.apple.instruments.server.services.sysmontap"
	deviceInfoService  = "com.apple.instruments.server.services.deviceinfo"

	sysmonChannel     = 1
	deviceInfoChannel = 2

	// foregroundPriority is the least scheduling priority of a process that
	// serves what is on screen. iOS drops the others to 4 within a second.
	foregroundPriority = 31
)

var (
	// streamPeriod is how often the device sends its process table: in full
	// at first, then only what changed.
	streamPeriod = time.Second
	// newValuesWait is how long a reading waits for values that no reading
	// took yet: a healthy device skips a second now and then.
	newValuesWait = 2500 * time.Millisecond
	// firstValuesWait is how long a reading waits for the table of a stream
	// it just started, which takes about a second. Now and then the service
	// accepts the start and sends nothing, on that connection only.
	firstValuesWait = 5 * time.Second
	// firstRetry and lastRetry bound the wait before a sustained source
	// connects again, which doubles with every failure in turn.
	firstRetry, lastRetry = time.Second, 30 * time.Second
	// listEvery is the least time before the apps are listed again for a
	// process that a list answered without an app.
	listEvery = 5 * time.Second
)

// procAttrs are the values of a process the device is asked for, in the
// order its rows have them.
var procAttrs = []any{"pid", "name", "physFootprint", "coalitionID", "priority", "startAbsTime"}

// iosProc is a row of the device's process table.
type iosProc struct {
	pid       int
	name      string
	footprint int64
	// coalition groups an app with the processes that work for it, such as
	// its WebContent processes.
	coalition int64
	priority  int64
	started   int64
}

// instruments reads an iOS or tvOS device's processes from one connection,
// which it opens at the first reading and again after it was lost.
type instruments struct {
	// dial connects to the service; the first time it may bring the tunnel up.
	dial func(ctx context.Context, first bool) (net.Conn, error)
	// hold keeps the tunnel up until the function it returns is called.
	hold func() (release func())

	sustained bool
	release   func()        // of hold, once it was called
	dialed    bool          // dial was called before
	lost      error         // why the last reading failed, when sustained
	retryAt   time.Time     // when to connect again after that
	retryIn   time.Duration // the wait before it

	// Of Read, which one caller at a time calls.
	conn     *dtxConn
	names    map[string]string // an app's process name, by app id
	lastList time.Time

	// mu guards what the connection's reader fills in.
	mu     sync.Mutex
	procs  map[int]iosProc
	apps   map[int]string // app id by pid, "" for a process that is none
	at     time.Time      // when the newest values arrived
	fresh  chan struct{}  // holds one token while no reading took them
	ended  chan struct{}  // closed when the connection ended
	failed error
}

// coreDeviceMajor is the first version whose services are reached through
// the CoreDevice tunnel.
const coreDeviceMajor = 17

// ForApple is the source of the iOS or tvOS device or simulator udid.
func ForApple(info *core.PlatformInfo, udid string) (Source, error) {
	if info != nil && info.IsSimulator {
		return NewSimulator(udid), nil
	}
	if info != nil {
		version, _, _ := strings.Cut(info.OSVersion, ".")
		if major, err := strconv.Atoi(version); err == nil && major < coreDeviceMajor {
			return nil, &core.UnsupportedError{Msg: fmt.Sprintf("reading memory needs version %d or later, and this device has %s", coreDeviceMajor, info.OSVersion)}
		}
	}
	return NewInstruments(udid), nil
}

// NewInstruments is the source of an iOS or tvOS device, version 17 or
// later. Nothing is opened until Read.
func NewInstruments(udid string) Source {
	return newInstruments(func(ctx context.Context, first bool) (net.Conn, error) {
		return coredevice.DialDeviceService(ctx, udid, instrumentsService, first)
	}, func() func() { return coredevice.HoldTunnel(udid) })
}

func newInstruments(dial func(context.Context, bool) (net.Conn, error), hold func() func()) *instruments {
	return &instruments{dial: dial, hold: hold, names: map[string]string{}}
}

func (s *instruments) Measure() string { return MeasureFootprint }

// Sustain makes the source hold the device's tunnel from its first reading
// to Close, and wait between its tries to connect again after a loss.
func (s *instruments) Sustain() { s.sustained = true }

func (s *instruments) Close() error {
	s.disconnect()
	if s.release != nil {
		s.release()
		s.release = nil
	}
	return nil
}

func (s *instruments) disconnect() {
	if s.conn != nil {
		_ = s.conn.send(sysmonChannel, "stop") // the connection's end stops it too
		_ = s.conn.conn.Close()
		<-s.ended
		s.conn = nil
	}
}

func (s *instruments) Read(ctx context.Context, targets []Target) (Reading, error) {
	start := now()
	if s.sustained && s.release == nil {
		s.release = s.hold()
	}
	if s.conn == nil && start.Before(s.retryAt) {
		return Reading{}, fmt.Errorf("%w; connecting again in %d s", s.lost, int(s.retryAt.Sub(start).Seconds())+1)
	}
	fresh := s.conn == nil
	r, err := s.read(ctx, targets)
	if fresh && errors.Is(err, errNoValues) {
		s.disconnect()
		r, err = s.read(ctx, targets)
	}
	if err != nil {
		s.disconnect() // the next reading starts afresh
		if s.sustained {
			s.retryIn = min(max(2*s.retryIn, firstRetry), lastRetry)
			s.lost, s.retryAt = err, now().Add(s.retryIn)
		}
		return Reading{}, err
	}
	s.retryIn = 0
	r.Took = now().Sub(start)
	return r, nil
}

// errNoValues is a stream that is silent.
var errNoValues = errors.New("no new values from the device")

func (s *instruments) read(ctx context.Context, targets []Target) (Reading, error) {
	wait := newValuesWait
	if s.conn == nil {
		if err := s.start(ctx); err != nil {
			return Reading{}, err
		}
		wait = firstValuesWait
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-s.fresh:
	case <-s.ended:
		return Reading{}, fmt.Errorf("the device's process stream ended: %w", s.failed)
	case <-timer.C:
		return Reading{}, errNoValues
	case <-ctx.Done():
		return Reading{}, fmt.Errorf("no values from the device: %w", ctx.Err())
	}
	if s.needsList(targets) {
		if err := s.listApps(ctx); err != nil {
			return Reading{}, err
		}
	}
	return s.measure(targets), nil
}

// start connects and asks for the stream.
func (s *instruments) start(ctx context.Context) error {
	first := !s.dialed
	s.dialed = true
	c, err := s.dial(ctx, first)
	if err != nil {
		return err
	}
	conn := newDTX(c)
	ended := make(chan struct{})
	s.mu.Lock()
	s.procs, s.apps = map[int]iosProc{}, map[int]string{}
	s.fresh, s.ended, s.failed = make(chan struct{}, 1), ended, nil
	s.mu.Unlock()
	s.conn, s.lastList = conn, time.Time{}
	go func() {
		defer close(ended)
		s.failed = conn.serve(s.take)
	}()
	if err := conn.openChannel(ctx, sysmonChannel, sysmonService); err != nil {
		return err
	}
	if err := conn.openChannel(ctx, deviceInfoChannel, deviceInfoService); err != nil {
		return err
	}
	if _, err := conn.call(ctx, sysmonChannel, "setConfig:", map[string]any{
		"ur": int(streamPeriod / time.Millisecond), "sampleInterval": int(streamPeriod), "bm": 0, "cpuUsage": false,
		"procAttrs": procAttrs,
		// With no system value at all the service ends the connection.
		"sysAttrs": []any{"vmFreeCount"},
	}); err != nil {
		return err
	}
	return conn.send(sysmonChannel, "start")
}

// take updates the process table from a message of the stream.
func (s *instruments) take(m dtxMessage) {
	parts, _ := m.payload.([]any)
	if m.channel != -sysmonChannel || len(parts) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	took := false
	for _, p := range parts {
		part, _ := p.(map[string]any)
		dead, _ := part["DeadProcesses"].([]any)
		for _, d := range dead {
			delete(s.procs, int(number(d)))
			delete(s.apps, int(number(d)))
		}
		rows, ok := part["Processes"].(map[string]any)
		if !ok {
			continue
		}
		took = true
		for key, v := range rows {
			pid, err := strconv.Atoi(key)
			vals, _ := v.([]any)
			if err != nil || len(vals) != len(procAttrs) {
				continue
			}
			name, _ := vals[1].(string)
			row := iosProc{pid, name, number(vals[2]), number(vals[3]), number(vals[4]), number(vals[5])}
			if old, ok := s.procs[pid]; ok && (old.started != row.started || s.apps[pid] == "" && old.name != name) {
				// Another process with the same pid, or one that only now is
				// the app: launchd's xpcproxy becomes it.
				delete(s.apps, pid)
			}
			s.procs[pid] = row
		}
	}
	if took {
		s.at = now()
		select {
		case s.fresh <- struct{}{}:
		default:
		}
	}
}

// number is a plist number.
func number(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case uint64:
		return int64(n)
	case float64:
		return int64(n)
	}
	return 0
}

// needsList reports whether the apps must be listed: at first, and when a
// wanted app has no process while there is one that may be it: at once for
// one that no list has answered, and every listEvery for one that has the
// app's name and was answered without an app.
func (s *instruments) needsList(targets []Target) bool {
	if s.lastList.IsZero() {
		return true
	}
	again := now().Sub(s.lastList) >= listEvery
	s.mu.Lock()
	defer s.mu.Unlock()
	running := map[string]bool{}
	for pid := range s.procs {
		running[s.apps[pid]] = true
	}
	for _, t := range targets {
		if t.AppID == "" || running[t.AppID] {
			continue
		}
		name, named := s.names[t.AppID]
		for pid, p := range s.procs {
			app, answered := s.apps[pid]
			if !answered && (!named || p.name == name) || again && app == "" && named && p.name == name {
				return true
			}
		}
	}
	return false
}

// listApps asks the device which app each process is.
func (s *instruments) listApps(ctx context.Context) error {
	s.mu.Lock()
	asked := slices.Collect(maps.Keys(s.procs))
	s.mu.Unlock()
	v, err := s.conn.call(ctx, deviceInfoChannel, "runningProcesses")
	if err != nil {
		return err
	}
	list, ok := v.([]any)
	if !ok {
		return errors.New("runningProcesses: the device answered no list")
	}
	s.lastList = now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, pid := range asked {
		s.apps[pid] = ""
	}
	for _, x := range list {
		p, _ := x.(map[string]any)
		app, _ := p["bundleIdentifier"].(string)
		s.apps[int(number(p["pid"]))] = app
	}
	return nil
}

// measure answers the targets from the process table.
func (s *instruments) measure(targets []Target) Reading {
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-s.fresh: // values that came while the apps were listed: this reading takes them
	default:
	}
	procs := slices.SortedFunc(maps.Values(s.procs), func(a, b iosProc) int { return a.pid - b.pid })
	owner := map[int64]string{} // app id by coalition
	for _, p := range procs {
		if app := s.apps[p.pid]; app != "" {
			s.names[app] = p.name
			if p.coalition != 0 {
				owner[p.coalition] = app
			}
		}
	}
	appOf := func(p iosProc) string {
		if app := s.apps[p.pid]; app != "" {
			return app
		}
		return owner[p.coalition]
	}
	picked := pick(0, targets, procs, func(p iosProc) int { return p.pid }, func(t Target, p iosProc) bool {
		return (t.Process == "" || p.name == t.Process) && (t.AppID == "" || appOf(p) == t.AppID)
	})
	measured := map[int]Process{}
	for _, pid := range picked.pids {
		p := s.procs[pid]
		front := p.priority >= foregroundPriority
		measured[pid] = Process{PID: pid, Name: p.name, AppID: appOf(p), Bytes: p.footprint, Foreground: &front}
	}
	return Reading{At: s.at, Usages: picked.usages(measured)}
}
