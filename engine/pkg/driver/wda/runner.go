package wda

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/xcodecache"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
)

const (
	wdaBasePort  = uint16(8100)
	wdaPortRange = uint16(1000)
	buildTimeout = 10 * time.Minute
	// startupTimeout covers the full window from invoking
	// `xcodebuild test-without-building` to WDA's FBWebServer printing
	// "ServerURLHere->...". On CI macos-latest with Xcode 26.3 + iOS 26
	// simulator, the xcodebuild bootstrap + test-runtime spawn alone
	// consumes ~75 seconds before XCTest even prints "Running tests..."
	// (vs ~10s on a fast local Mac). At 90s the budget left for WDA's
	// own startup was only ~15s — too tight, flaked ~67% of soak runs.
	// Bumped to 600s to match upstream maestro's
	// MAESTRO_DRIVER_STARTUP_TIMEOUT — sized for the slowest CI path
	// we've seen (>250s under load). Local runs see "ServerURLHere->"
	// in <30s so they pay nothing for the larger budget.
	startupTimeout = 600 * time.Second
	// maxStartupAttempts caps the retry loop in Start. On CI macos-latest
	// xcodebuild test-without-building intermittently hangs after launch —
	// emits a few "[MT] IDERunDestination" lines then never opens WDA's
	// HTTP listener. Killing it and retrying clears the hang ~80% of the
	// time, so 4 attempts (1 initial + 3 retries) reduces the effective
	// startup-fail rate from the ~40% per-attempt baseline to a fraction
	// of a percent in theory. Each failed attempt waits the stall window
	// (60s) before giving up, so 4 attempts cap at ~4 minutes worst case.
	maxStartupAttempts = 4
	// stallDetectWindow is how long waitForStartup waits with no new log
	// output before declaring xcodebuild stalled. A healthy startup emits
	// new log lines every few seconds (xcodebuild bootstrap, XCTest init,
	// then WDA's "ServerURLHere->" marker). 60s of silence is reliable
	// hung-process evidence.
	stallDetectWindow = 60 * time.Second
)

// Runner handles building and running WDA on iOS devices.
type Runner struct {
	runtimeChecked  bool
	runtimeError    error
	runtimePlatform string
	runtimeVersion  string
	listSimulators  func() ([]simulator.SimulatorDevice, error)
	// checkSimulator reports whether the device is a simulator; nil means
	// isSimulator (simctl).
	checkSimulator func() (bool, error)
	// lookupTV reports whether a physical device is an Apple TV; nil means
	// physicalTVLookup.
	lookupTV            func(udid string) (DevicectlTV, bool, error)
	deviceUDID          string
	teamID              string
	wdaBundleID         string
	port                uint16
	wdaPath             string
	buildDir            string
	cmd                 *exec.Cmd
	logFile             *os.File
	portForwardListener io.Closer // Port forwarding for physical devices (go-ios)
	isSimulatorCache    bool      // Cached device type
	baseURL             string    // Where WDA answers; "" means localhost:port
	reach               *reachDeps
	devicectl           *DevicectlLookup // What devicectl said while Start reached WDA
	seq                 int64            // This runner's number in the process (result bundle names)
	resultBundles       []string         // Result bundles this runner's test runs wrote, removed by Stop
	runs                int              // Test runs started, across starts and restarts (result bundle names)
	// xctestrun is the build's xctestrun, found by the first start; a
	// restart reuses it. runXctestrun is this runner's copy of it, with its
	// port and start ID, which its xcodebuild reads; Stop removes it.
	xctestrun    string
	runXctestrun string
	releaseUse   func() // Removes this runner's in-use stamp
	// startID names the current start attempt: startOnce sets it in WDA's
	// UPGRADE_TIMESTAMP, which WDA's GET /status answers as
	// value.build.upgradedAt, so waitWDAReady tells this start's WDA from
	// one an earlier start left answering on the port.
	startID string
	// runCtx is the context Start was given (the attach's), which Stop
	// ends: a restart's xcodebuild runs under it, so a restart that one
	// step's context asked for outlives that step.
	runCtx    context.Context
	runCancel context.CancelFunc // Ends runCtx: Stop ends a running restart
	// restartMu guards restartRun and lastRestart. restartRun is the
	// restart running now, nil when none is; lastRestart is the one that
	// ended last.
	restartMu   sync.Mutex
	restartRun  *restartRun
	lastRestart *restartRun
	// logStart is where the current start attempt's output begins in
	// runnerLog: earlier attempts and starts append before it, and their
	// ready marker and address are not this attempt's.
	logStart int64
}

// NewRunner creates a new WDA runner.
// The WDA port is derived from the device UDID so each simulator gets a
// deterministic, unique port without scanning.
func NewRunner(deviceUDID, teamID, wdaBundleID string) *Runner {
	return &Runner{
		deviceUDID:  deviceUDID,
		teamID:      teamID,
		wdaBundleID: wdaBundleID,
		port:        PortFromUDID(deviceUDID),
		seq:         xcodecache.NextRunnerSeq(),
	}
}

// Devicectl returns what devicectl said about the device while Start reached
// WDA, or nil when Start did not ask it (a simulator, or a device usbmuxd or
// a go-ios tunnel reached). devicectl takes up to 10 s on a locked device, so
// callers reuse this reading rather than ask again.
func (r *Runner) Devicectl() *DevicectlLookup {
	return r.devicectl
}

// Port returns the WDA port allocated for this runner's device.
func (r *Runner) Port() uint16 {
	return r.port
}

// BaseURL returns the address the WDA client should use: localhost:port
// for a simulator or a usbmuxd-forwarded device, else the address Start
// reached WDA at.
func (r *Runner) BaseURL() string {
	if r.baseURL != "" {
		return r.baseURL
	}
	return fmt.Sprintf("http://localhost:%d", r.port)
}

// PortFromUDID derives a deterministic port from a device UDID.
// Uses the last UUID segment (12 fully random hex chars in UUID v4),
// parsed as an integer mod 1000, added to base port 8100.
// Range: 8100–9099.
// Exported for use by CLI to check device availability before starting.
func PortFromUDID(udid string) uint16 {
	seg := udid
	if idx := strings.LastIndex(udid, "-"); idx >= 0 {
		seg = udid[idx+1:]
	}
	// Bound to the last 12 hex chars before parsing. A standard UUID's final
	// segment is already exactly 12 chars, so UUID-derived ports are unchanged;
	// a legacy 40-char hyphenless UDID would otherwise overflow uint64 in
	// ParseUint and fall back to 8100 for every device — colliding in parallel
	// runs (#129).
	if len(seg) > 12 {
		seg = seg[len(seg)-12:]
	}
	val, err := strconv.ParseUint(seg, 16, 64)
	if err != nil {
		return wdaBasePort // fallback to 8100 if the tail isn't hex
	}
	return wdaBasePort + uint16(val%uint64(wdaPortRange))
}

// buildSlot lets one Runner of this process at a time build in a build
// directory. Those that waited for a build that failed take its failure, when
// it is not about the phone it was for (failed), and do not each run the same
// xcodebuild again.
type buildSlot struct {
	mu     sync.Mutex
	builds atomic.Int64 // builds that have ended
	failed error        // under mu: the last one's failure, when another phone's build would fail as it did
}

// buildSlots are the slots by build directory, and buildTimes, by device, when
// its last Build ended, or the zero time while it runs.
var buildSlots, buildTimes sync.Map

// BuildState reports whether WebDriverAgent is being built for the device udid,
// or waits for another device's build, and, when not, when that last ended (the
// zero time: never).
func BuildState(udid string) (building bool, ended time.Time) {
	v, ok := buildTimes.Load(udid)
	if !ok {
		return false, time.Time{}
	}
	ended = v.(time.Time)
	return ended.IsZero(), ended
}

// Build compiles WDA for the target device.
// Uses a persistent build cache directory specific to iOS version, device type, and team ID.
func (r *Runner) Build(ctx context.Context) error {
	if err := r.configureRuntime(); err != nil {
		return err
	}
	wdaPath, err := GetWDAPath()
	if err != nil {
		return err
	}
	r.wdaPath = wdaPath

	// Get build cache directory specific to this configuration
	r.buildDir, err = r.getBuildCacheDir()
	if err != nil {
		return fmt.Errorf("failed to get build cache directory: %w", err)
	}

	if err := os.MkdirAll(r.buildDir, 0o755); err != nil {
		return fmt.Errorf("failed to create build directory: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(r.buildDir, "logs"), 0o755); err != nil {
		return fmt.Errorf("failed to create logs directory: %w", err)
	}

	destination := ""
	if _, err := r.findXctestrun(); err != nil {
		destination = r.destination() // asks simctl, so before the slot
	}

	// Phones of one team and iOS version share the directory: one of them
	// builds, and the others wait and then find its build. Only this counts as
	// building (BuildState): the lookups above have no time limit, and one that
	// hangs is no build.
	v, _ := buildSlots.LoadOrStore(r.buildDir, &buildSlot{})
	slot := v.(*buildSlot)
	before := slot.builds.Load()
	buildTimes.Store(r.deviceUDID, time.Time{})
	defer func() { buildTimes.Store(r.deviceUDID, time.Now()) }()
	slot.mu.Lock()
	defer slot.mu.Unlock()

	// Check if already built by looking for xctestrun file
	if _, err := r.findXctestrun(); err == nil {
		// Build exists - skip rebuilding
		fmt.Printf("  ✓ Using cached WebDriverAgent build (%s)\n", filepath.Base(r.buildDir))
		return nil
	}
	if slot.failed != nil && slot.builds.Load() != before {
		return slot.failed // the build this one waited for
	}
	if destination == "" {
		return fmt.Errorf("the WebDriverAgent build in %s was removed meanwhile; try again", r.buildDir)
	}
	shared, err := r.build(ctx, destination)
	slot.failed = nil
	if shared {
		slot.failed = err
	}
	slot.builds.Add(1)
	return err
}

// build runs xcodebuild in the build directory for destination. shared reports whether its
// failure would be another phone's too (sharedBuildFailure).
func (r *Runner) build(ctx context.Context, destination string) (shared bool, err error) {
	fmt.Println("\n  ⏳ Building WebDriverAgent for the first time...")
	fmt.Println("     This may take 5-10 minutes depending on your machine.")
	fmt.Println("     Next time it will be much faster (cached builds are reused).")
	fmt.Println()

	logPath := filepath.Join(r.buildDir, "logs", "build.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		return false, fmt.Errorf("failed to create log file: %w", err)
	}
	defer func() {
		if err := logFile.Close(); err != nil {
			logger.Warn("failed to close build log file: %v", err)
		}
	}()

	buildCtx, cancel := context.WithTimeout(ctx, buildTimeout)
	defer cancel()

	projectPath := filepath.Join(r.wdaPath, "WebDriverAgent.xcodeproj")

	// xcodebuild honours the active developer directory.
	xcodeMajor := 0
	if out, err := exec.CommandContext(buildCtx, "xcodebuild", "-version").Output(); err == nil {
		xcodeMajor = parseXcodeMajor(string(out))
	}
	args := r.buildArguments(projectPath, destination)
	if !r.IsTV() && xcodeMajor >= 27 {
		args = append(args, "IPHONEOS_DEPLOYMENT_TARGET="+wdaMinDeploymentTarget)
	}
	cmd := exec.CommandContext(buildCtx, "xcodebuild", args...)
	cmd.Stdout = logFile
	cmd.Stderr = logFile

	if err := cmd.Run(); err != nil {
		// With xcodebuild's error line, which the list of destinations after
		// it can push far above the log's end, and its reasons for the
		// device's ineligible entries, as Start's error has: they say a
		// phone CoreDevice lost, and a locked one, from any other failure.
		log, _ := os.ReadFile(logPath)
		quote := tailLog(logPath, 20)
		if line := xcodebuildError(string(log)); !strings.Contains(quote, line) {
			quote = line + "\n" + quote
		}
		shared := sharedBuildFailure(string(log), ctx.Err() == nil && buildCtx.Err() != nil)
		return shared, fmt.Errorf("build failed:\n%s\n\nFull log: %s", withIneligible(quote, string(log), r.deviceUDID), logPath)
	}

	if _, err := r.findXctestrun(); err != nil {
		return false, err
	}

	xcodecache.MarkBuiltHere(r.buildDir)
	fmt.Println("WebDriverAgent build complete")
	return false, nil
}

// sharedBuildFailure reports whether the build that wrote log failed for a
// reason that every phone of its team and iOS version shares, such as signing:
// xcodebuild found the phone and began to build, or ran out of its time
// (timedOut), and no line is about that phone.
func sharedBuildFailure(log string, timedOut bool) bool {
	if !timedOut && !strings.Contains(log, "BUILD FAILED **") || xcodebuildError(log) != "" {
		return false
	}
	for _, own := range []string{"Ineligible destinations", "registered", "selected device", "is locked", "is not available", "Developer Mode"} {
		if strings.Contains(log, own) {
			return false
		}
	}
	return true
}

func (r *Runner) buildArguments(projectPath, destination string) []string {
	args := []string{
		"build-for-testing",
		"-project", projectPath,
		"-scheme", r.runnerScheme(),
		"-destination", destination,
		"-derivedDataPath", r.derivedDataPath(),
		"-allowProvisioningUpdates",
		fmt.Sprintf("DEVELOPMENT_TEAM=%s", r.teamID),
		xcodecache.NoIndexStoreSetting,
	}
	if r.wdaBundleID != "" {
		args = append(args, fmt.Sprintf("PRODUCT_BUNDLE_IDENTIFIER=%s", r.wdaBundleID))
	}
	if r.IsTV() {
		args = append(args, "TVOS_DEPLOYMENT_TARGET=15.1")
	}
	return args
}

// Start runs WDA on the device. Wraps a per-attempt startOnce in a retry
// loop that detects xcodebuild stalls (no log output for stallDetectWindow)
// and kills + retries up to maxStartupAttempts times. Matches the
// equivalent retry logic in pkg/driver/devicelab_ios/setup.go.
func (r *Runner) Start(ctx context.Context) error {
	r.runCtx, r.runCancel = context.WithCancel(ctx)
	return r.start(ctx, false)
}

// runnerLog is the file this phone's WDA writes to, and a start reads to see
// how it went. Each phone has its own: phones of one team and iOS version share
// the build directory, and a start that read another phone's output would take
// that phone's failure for its own.
func (r *Runner) runnerLog() string {
	return filepath.Join(r.buildDir, "logs", "runner-"+r.deviceUDID+".log")
}

// start is Start under ctx, the context WDA's xcodebuild runs under. A
// restart appends to the phone's log (runnerLog), which holds why the WDA before it went;
// otherwise the first attempt starts the log afresh.
//
// A restart reuses what the first start found, none of which changes
// mid-session: the build's xctestrun, whether the device is a simulator,
// and the build directory prepareRun readied.
func (r *Runner) start(ctx context.Context, restart bool) error {
	if !restart || r.xctestrun == "" {
		xctestrun, err := r.findXctestrun()
		if err != nil {
			return err
		}
		r.xctestrun = xctestrun

		// Check if this is a simulator or physical device
		check := r.checkSimulator
		if check == nil {
			check = r.isSimulator
		}
		r.isSimulatorCache, _ = check()

		r.prepareRun()
	}

	logPath := r.runnerLog()

	if restart {
		if f, ferr := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); ferr == nil {
			fmt.Fprintln(f, "=== restart: WDA reset or refused the connection; starting it again ===")
			_ = f.Close()
		}
	}

	var lastErr error
	for attempt := 1; attempt <= maxStartupAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			// The attach was cancelled or the daemon is shutting down.
			return fmt.Errorf("WDA not started: %w", err)
		}
		if attempt > 1 {
			banner := fmt.Sprintf(
				"  ⚠ WDA startup failed on attempt %d/%d: %v",
				attempt-1, maxStartupAttempts, lastErr,
			)
			fmt.Fprintln(os.Stderr, banner)
			fmt.Fprintf(os.Stderr, "  ↻ Retrying (attempt %d/%d)...\n", attempt, maxStartupAttempts)
			// Mirror banner into the runner log so the failure artifact
			// captures the full retry history. Use append mode so we
			// don't lose the previous attempt's xcodebuild output.
			if f, ferr := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o644); ferr == nil {
				fmt.Fprintln(f, banner)
				fmt.Fprintf(f, "=== attempt %d/%d ===\n", attempt, maxStartupAttempts)
				_ = f.Close()
			}
			// Reset the simulator before retrying. Killing xcodebuild alone
			// doesn't unwedge a stuck CoreSimulator daemon — if the sim is
			// in a bad state every xcodebuild retry hits the same wall.
			// shutdown+boot on the same UDID clears CoreSimulator without
			// losing installed apps. Sim-only — physical devices don't
			// have a simctl equivalent (and don't suffer this CI-runner
			// wedge pattern anyway).
			if r.isSimulatorCache {
				if rerr := resetSimulator(ctx, r.deviceUDID); rerr != nil {
					fmt.Fprintf(os.Stderr, "  ⚠ simctl reset failed: %v (continuing anyway)\n", rerr)
				}
			}
		}

		err := r.startOnce(ctx, r.xctestrun, logPath, attempt, attempt == 1 && !restart)
		if err == nil {
			// For physical devices, forward the WDA port from device to localhost.
			if !r.isSimulatorCache {
				if pferr := r.startPortForward(logPath); pferr != nil {
					// A restart keeps the result bundles (one holds why
					// the WDA before it went) and the build's in-use
					// stamp until Stop: the attach is still alive.
					if restart {
						r.stopProcess()
					} else {
						r.Stop()
					}
					return fmt.Errorf("failed to start port forwarding: %w", pferr)
				}
			}
			// The log's ready marker only says WDA's listener opened; WDA
			// has started once GET /status answers ready. Not answering
			// within wdaReadyBudget is a retryable startup failure.
			// An ended ctx (the attach cancelled, the daemon shutting
			// down) ends the start rather than retrying it.
			if rerr := waitWDAReady(ctx, r.BaseURL(), r.startID); rerr != nil {
				r.stopProcess()
				if ctx.Err() != nil {
					return fmt.Errorf("WDA not started: %w", rerr)
				}
				lastErr = rerr
				continue
			}
			if attempt > 1 {
				fmt.Fprintf(os.Stderr, "  ✓ WDA started on attempt %d/%d\n", attempt, maxStartupAttempts)
			}
			fmt.Println("WebDriverAgent started")
			return nil
		}
		// Deterministic configuration failures won't be fixed by retrying —
		// report the real error immediately instead of burning ~4 blind
		// attempts (#118).
		var perm *permanentStartupError
		if errors.As(err, &perm) {
			return fmt.Errorf("WDA failed to start: %w", err)
		}
		lastErr = err
	}
	return fmt.Errorf(
		"WDA failed to start after %d attempts: %w",
		maxStartupAttempts, lastErr,
	)
}

// restartRun is one restart of WDA, run in the background under the
// context Start was given.
type restartRun struct {
	done  chan struct{} // Closed when the restart ends
	err   error         // Set before done closes
	ended time.Time     // Set before done closes
	// claimed is set once a caller has the restart's result; a restart
	// whose callers all stopped waiting is unclaimed, and the next Restart
	// takes its success rather than restarting WDA again.
	claimed bool
}

// restartRetryInterval is how long a failed restart is answered from memory:
// a Restart within it returns that failure at once rather than restarting
// WDA again. A variable so tests can shorten it.
var restartRetryInterval = 60 * time.Second

// Restart stops WDA's xcodebuild process and port forward and starts it
// again, readiness wait included, keeping the build's in-use stamp. A
// session start that WDA reset calls it through the driver's restart hook,
// with that step's context.
//
// The restart runs in the background under the context Start was given, so
// the new xcodebuild outlives the step that asked for it; the caller waits
// for it only while ctx lasts, and an ended ctx is returned. A Restart while
// one runs waits for that one. A restart that ended with no caller waiting
// is the next Restart's: its success is returned without restarting again.
// A failed restart is returned at once to every Restart within
// restartRetryInterval of it, so a WDA that will not come back fails each
// step promptly instead of restarting it once per step.
func (r *Runner) Restart(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("WDA not restarted: %w", err)
	}
	r.restartMu.Lock()
	run := r.restartRun
	if run == nil {
		if last := r.lastRestart; last != nil {
			if last.err == nil && !last.claimed {
				last.claimed = true
				r.restartMu.Unlock()
				return nil
			}
			if last.err != nil && time.Since(last.ended) < restartRetryInterval {
				r.restartMu.Unlock()
				return fmt.Errorf("WDA not restarted: the restart %s ago failed: %w",
					time.Since(last.ended).Round(time.Second), last.err)
			}
		}
		run = r.beginRestart()
	}
	r.restartMu.Unlock()

	select {
	case <-run.done:
		r.restartMu.Lock()
		run.claimed = true
		r.restartMu.Unlock()
		return run.err
	case <-ctx.Done():
		return fmt.Errorf("WDA restart still running when the step ended: %w", ctx.Err())
	}
}

// beginRestart starts a restart in the background and records it as
// running; restartMu is held.
func (r *Runner) beginRestart() *restartRun {
	runCtx := r.runCtx
	if runCtx == nil {
		runCtx = context.Background()
	}
	run := &restartRun{done: make(chan struct{})}
	r.restartRun = run
	go func() {
		r.stopProcess()
		r.baseURL = ""
		err := r.start(runCtx, true)
		if err != nil {
			logger.Warn("WDA restart failed: %v", err)
		}
		r.restartMu.Lock()
		run.err, run.ended = err, time.Now()
		r.restartRun, r.lastRestart = nil, run
		r.restartMu.Unlock()
		close(run.done)
	}()
	return run
}

// endRestart ends runCtx, which ends a restart that is running, and waits
// for that restart to end.
func (r *Runner) endRestart() {
	if r.runCancel != nil {
		r.runCancel()
	}
	r.restartMu.Lock()
	run := r.restartRun
	r.restartMu.Unlock()
	if run != nil {
		<-run.done
	}
}

// wdaReadyBudget bounds waitWDAReady; wdaReadyPoll is the wait between
// two GET /status requests. Variables so tests can shorten them.
var (
	wdaReadyBudget = 30 * time.Second
	wdaReadyPoll   = 250 * time.Millisecond
)

// startIDs numbers the start attempts of this process; newStartID pairs
// the number with the time, so no two starts on a device share an ID.
var startIDs atomic.Int64

// newStartID returns a start attempt's ID, for WDA's UPGRADE_TIMESTAMP.
func newStartID() string {
	return fmt.Sprintf("maestro-d-%d-%d-%d", os.Getpid(), time.Now().UnixNano(), startIDs.Add(1))
}

// waitWDAReady polls GET baseURL/status until probeWDA finds it ready
// (HTTP 200, value.ready true or absent) and, with a startID, this start's
// WDA, within wdaReadyBudget. An answer naming another start is an earlier
// WDA still holding the port, about to be replaced. It logs the attempts
// and time it took either way; past the budget it returns a retryable
// error naming the URL and the last failure. When ctx ends it stops
// polling and returns ctx.Err().
func waitWDAReady(ctx context.Context, baseURL, startID string) error {
	start := time.Now()
	var lastErr error
	staleLogged := false
	for attempts := 1; ; attempts++ {
		lastErr = probeWDA(ctx, baseURL, true, startID)
		elapsed := time.Since(start).Round(time.Millisecond)
		if lastErr == nil {
			logger.Info("WDA ready: GET %s/status answered 200 after %d attempts in %s", baseURL, attempts, elapsed)
			return nil
		}
		if err := ctx.Err(); err != nil {
			logger.Info("WDA readiness wait at %s ended after %d attempts in %s: %v", baseURL, attempts, elapsed, err)
			return err
		}
		var stale *staleWDAError
		if errors.As(lastErr, &stale) && !staleLogged {
			staleLogged = true
			logger.Info("WDA at %s is an earlier start's (upgradedAt %s, this start %s); waiting for this start's", baseURL, stale.got, startID)
		}
		if time.Since(start)+wdaReadyPoll > wdaReadyBudget {
			logger.Warn("WDA not ready: GET %s/status after %d attempts in %s: %v", baseURL, attempts, elapsed, lastErr)
			return fmt.Errorf("WDA not ready: GET %s/status did not answer ready within %s: %w", baseURL, wdaReadyBudget, lastErr)
		}
		poll := time.NewTimer(wdaReadyPoll)
		select {
		case <-ctx.Done():
			poll.Stop()
			logger.Info("WDA readiness wait at %s ended after %d attempts in %s: %v", baseURL, attempts, elapsed, ctx.Err())
			return ctx.Err()
		case <-poll.C:
		}
	}
}

// startOnce performs one launch+wait attempt. On stall (no log output
// for stallDetectWindow) it stops the xcodebuild subprocess and returns
// an error tagged for retry. Caller (Start) owns the retry decision.
//
// truncate starts the log afresh; otherwise the attempt appends to it.
// Either way only what this attempt writes is read for its startup.
func (r *Runner) startOnce(ctx context.Context, xctestrun, logPath string, attempt int, truncate bool) error {
	// Write this runner's copy of the xctestrun each attempt: each attempt
	// has its own start ID. The build's xctestrun is only read, so another
	// runner on this build never changes what this one's xcodebuild reads.
	r.startID = newStartID()
	r.runXctestrun = xcodecache.RunXctestrunPath(xctestrun, r.seq)
	if err := r.injectPort(xctestrun, r.runXctestrun); err != nil {
		return fmt.Errorf("failed to set WDA port in xctestrun: %w", err)
	}

	// Truncate on a start's first attempt, append on retries and restarts
	// so the log captures the full history.
	flags := os.O_CREATE | os.O_WRONLY
	if truncate {
		flags |= os.O_TRUNC
	} else {
		flags |= os.O_APPEND
	}
	logFile, err := os.OpenFile(logPath, flags, 0o644)
	if err != nil {
		return fmt.Errorf("failed to create log file: %w", err)
	}
	r.logFile = logFile
	r.logStart = 0
	if info, err := logFile.Stat(); err == nil {
		r.logStart = info.Size()
	}

	// Bundles are numbered across starts: a restart's must not replace the
	// one whose session log says why the WDA before it went.
	r.runs++
	bundle := xcodecache.ResultBundlePath(r.buildDir, r.seq, r.runs)
	if err := os.MkdirAll(filepath.Dir(bundle), 0o755); err != nil {
		return fmt.Errorf("failed to create results directory: %w", err)
	}
	_ = os.RemoveAll(bundle) // xcodebuild refuses an existing path
	r.resultBundles = append(r.resultBundles, bundle)
	r.cmd = execCommandContext(ctx, "xcodebuild",
		wdaTestArgs(r.runXctestrun, r.destination(), r.derivedDataPath(), bundle)...)
	r.cmd.Stdout = r.logFile
	r.cmd.Stderr = r.logFile

	if attempt == 1 {
		fmt.Println("Starting WebDriverAgent...")
	}

	if err := r.cmd.Start(); err != nil {
		return fmt.Errorf("failed to start WDA: %w", err)
	}

	// Watch for the process exiting before WDA is ready. A fast-failing
	// xcodebuild (bad -destination, missing runtime, …) previously looked
	// identical to a hang: the log stopped growing and the stall detector
	// misreported it 60s later, burning blind retries (#118).
	cmd := r.cmd
	exitCh := make(chan error, 1)
	go func() { exitCh <- cmd.Wait() }()

	if err := r.waitForStartup(logPath, exitCh); err != nil {
		// This attempt ends; the run (and its in-use stamp) goes on to the
		// next attempt.
		r.stopProcess()
		return err
	}
	return nil
}

// startPortForward makes WDA on a physical device reachable from the host:
// through usbmuxd when it lists the device, otherwise through CoreDevice or
// the address WDA printed in logPath. It records the address in baseURL.
func (r *Runner) startPortForward(logPath string) error {
	content, _ := r.readAttemptLog(logPath)
	deps := r.reach
	if deps == nil {
		d := defaultReachDeps()
		deps = &d
	}
	r.devicectl = nil
	d := *deps
	read := d.devicectlInfo
	d.devicectlInfo = func(udid string) (DevicectlDevice, error) {
		dev, err := read(udid)
		r.devicectl = &DevicectlLookup{Device: dev, Err: err}
		return dev, err
	}
	ep, err := reachWDA(r.deviceUDID, r.port, reportedServerURL(string(content)), d)
	if err != nil {
		return err
	}
	if ep.closer != nil {
		r.portForwardListener = ep.closer
	}
	r.baseURL = ep.baseURL
	return nil
}

// injectPort writes to dst a copy of the xctestrun plist src, with USE_PORT
// in its EnvironmentVariables so the WDA test runner process starts on the
// allocated port, and UPGRADE_TIMESTAMP, which its GET /status echoes, as
// the start's ID. src is only read.
//
// maestro-d: a simulator's WDA also gets USE_IP=127.0.0.1. A simulator
// shares the Mac's network stack, so without it WDA listens on every
// interface of the Mac: its LAN, VPN and bridge addresses too, where
// anything on the network, or a page in a browser on the same Mac, could
// read and drive the simulator with no authentication. The engine reaches
// a simulator's WDA at localhost (BaseURL) only. A physical device's WDA
// keeps its default: usbmuxd, CoreDevice or the address WDA prints reach
// it from outside the device.
func (r *Runner) injectPort(src, dst string) error {
	portStr := strconv.Itoa(int(r.port))
	bindIP := ""
	if r.isSimulatorCache {
		bindIP = simulatorBindIP
	}

	// Convert plist to JSON for easy manipulation
	jsonData, err := exec.Command("plutil", "-convert", "json", "-o", "-", src).Output()
	if err != nil {
		return fmt.Errorf("failed to read xctestrun: %w", err)
	}

	var plist map[string]interface{}
	if err := json.Unmarshal(jsonData, &plist); err != nil {
		return fmt.Errorf("failed to parse xctestrun: %w", err)
	}

	// Handle format version 2 (TestConfigurations array)
	if configs, ok := plist["TestConfigurations"].([]interface{}); ok {
		for _, cfg := range configs {
			cfgMap, _ := cfg.(map[string]interface{})
			if cfgMap == nil {
				continue
			}
			targets, _ := cfgMap["TestTargets"].([]interface{})
			for _, tgt := range targets {
				setPortEnv(tgt, portStr, r.startID, bindIP)
			}
		}
	} else {
		// Format version 1: top-level keys are test targets
		for key, val := range plist {
			if key == "__xctestrun_metadata__" {
				continue
			}
			setPortEnv(val, portStr, r.startID, bindIP)
		}
	}

	result, err := json.MarshalIndent(plist, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to serialize xctestrun: %w", err)
	}

	if err := os.WriteFile(dst, result, 0o644); err != nil {
		return fmt.Errorf("failed to write xctestrun: %w", err)
	}

	// Convert back to XML plist format
	if out, err := exec.Command("plutil", "-convert", "xml1", dst).CombinedOutput(); err != nil {
		return fmt.Errorf("failed to convert xctestrun to plist: %s: %w", out, err)
	}

	return nil
}

// simulatorBindIP is the one address a simulator's WDA listens on.
const simulatorBindIP = "127.0.0.1"

// setPortEnv sets USE_PORT, UPGRADE_TIMESTAMP (startID, when set) and
// USE_IP (bindIP, when set) in target's environment.
func setPortEnv(target interface{}, portStr, startID, bindIP string) {
	tgtMap, ok := target.(map[string]interface{})
	if !ok {
		return
	}
	env, ok := tgtMap["EnvironmentVariables"].(map[string]interface{})
	if !ok {
		env = make(map[string]interface{})
		tgtMap["EnvironmentVariables"] = env
	}
	env["USE_PORT"] = portStr
	if bindIP != "" {
		env["USE_IP"] = bindIP
	}
	if startID != "" {
		env["UPGRADE_TIMESTAMP"] = startID
	} else {
		delete(env, "UPGRADE_TIMESTAMP")
	}
}

// Stop ends a restart that is running, terminates the running WDA and removes this runner's result bundles
// and xctestrun copy.
func (r *Runner) Stop() {
	r.endRestart()
	r.stopProcess()
	xcodecache.RemoveResultBundles(r.resultBundles)
	r.resultBundles = nil
	if r.runXctestrun != "" {
		_ = os.Remove(r.runXctestrun)
		r.runXctestrun = ""
	}
	if r.releaseUse != nil {
		r.releaseUse()
		r.releaseUse = nil
	}
}

// stopProcess ends WDA's port forward and xcodebuild, keeping the build's
// in-use stamp and the result bundles, whose session logs say why a WDA
// went: a failed start attempt and Restart call it before the next start,
// Stop calls it and then removes the bundles and releases the stamp.
func (r *Runner) stopProcess() {
	// Stop port forwarding if running (for physical devices)
	if r.portForwardListener != nil {
		if err := r.portForwardListener.Close(); err != nil {
			logger.Warn("failed to close port forward listener: %v", err)
		}
		r.portForwardListener = nil
	}
	if r.cmd != nil {
		// A command whose context ended before it started has no process.
		if r.cmd.Process != nil {
			if err := r.cmd.Process.Kill(); err != nil {
				logger.Warn("failed to kill WDA process: %v", err)
			}
		}
		r.cmd = nil
	}
	if r.logFile != nil {
		if err := r.logFile.Close(); err != nil {
			logger.Warn("failed to close WDA log file: %v", err)
		}
		r.logFile = nil
	}
}

// prepareRun readies the build directory for a run: it removes the result
// bundles and xctestrun copies of earlier runs that died without Stop, the
// DerivedData/Logs/Test of runs that predate -resultBundlePath (neither is
// read again) and the logs of phones that have not run for a week, stamps the
// build as in use, and prunes sibling builds unused for DefaultMaxAge.
func (r *Runner) prepareRun() {
	xcodecache.RemoveOrphanResults(r.buildDir)
	xcodecache.RemoveOrphanRunXctestruns(filepath.Join(r.derivedDataPath(), "Build", "Products"))
	removeOldLogs(filepath.Join(r.buildDir, "logs"))
	// Another runner on this build (a second device of the same iOS
	// version) may be running xcodebuild, which keeps a log store in
	// Logs/Test; only an unheld build's is left over.
	if r.releaseUse == nil && !xcodecache.HeldByLiveRunner(r.buildDir) {
		_ = os.RemoveAll(filepath.Join(r.derivedDataPath(), "Logs", "Test"))
	}
	if r.releaseUse == nil {
		r.releaseUse = xcodecache.StampUse(r.buildDir, r.seq)
	}
	xcodecache.PruneBuildCache(filepath.Dir(r.buildDir), r.buildDir, xcodecache.DefaultMaxAge, false)
}

// runnerLogMaxAge is how long a phone's log is kept after its last line.
const runnerLogMaxAge = 7 * 24 * time.Hour

// removeOldLogs removes the WDA logs in dir last written over runnerLogMaxAge
// ago. Each simulator has a log too, and most are made for one run.
func removeOldLogs(dir string) {
	logs, _ := filepath.Glob(filepath.Join(dir, "runner*.log"))
	for _, log := range logs {
		if info, err := os.Stat(log); err == nil && time.Since(info.ModTime()) > runnerLogMaxAge {
			_ = os.Remove(log)
		}
	}
}

// wdaTestArgs is the xcodebuild test-without-building command line that
// runs WebDriverAgent, writing its result bundle (and the session log that
// grows for as long as WDA runs) to resultBundle.
func wdaTestArgs(xctestrun, destination, derivedData, resultBundle string) []string {
	return []string{
		"test-without-building",
		"-xctestrun", xctestrun,
		"-destination", destination,
		"-derivedDataPath", derivedData,
		"-resultBundlePath", resultBundle,
	}
}

// Cleanup stops WDA runner.
// Note: Build directory is now persistent and not removed to enable build reuse.
func (r *Runner) Cleanup() {
	r.Stop()
	// Build directory is persistent (in cache), don't remove it
}

// getBuildCacheDir returns the cache directory path for this specific configuration.
// Format: ~/.maestro-runner/cache/wda-builds/{config-name}/
// Examples:
//   - Simulator: sim-ios18.5-iphone/
//   - Real device: device-ios18.0-teamABC123/
func (r *Runner) getBuildCacheDir() (string, error) {
	// Get device info
	isSimulator, err := r.isSimulator()
	if err != nil {
		return "", err
	}

	iosVersion, err := r.getIOSVersion()
	if err != nil {
		return "", err
	}

	configName := wdaBuildCacheName(isSimulator, iosVersion, r.teamID, r.wdaBundleID)
	if r.IsTV() {
		configName = strings.Replace(strings.Replace(configName, "ios", "tvos", 1), "-iphone", "-tv", 1)
	}
	cacheDir := filepath.Join(config.GetCacheDir(), "wda-builds", configName)
	return cacheDir, nil
}

// BuildDir is the WebDriverAgent build directory Build resolved for this
// device ("" before Build).
func (r *Runner) BuildDir() string {
	return r.buildDir
}

// wdaMinDeploymentTarget is the oldest iOS that Xcode 27 builds for. The
// bundled WebDriverAgent project targets 12.0/13.0, which Xcode 27 refuses.
const wdaMinDeploymentTarget = "15.0"

// wdaBuildArgs is the xcodebuild build-for-testing command line for the
// bundled WebDriverAgent. On Xcode 27 and later it raises the deployment
// target to wdaMinDeploymentTarget; earlier Xcodes keep the project's own
// targets, so they can still build for iOS 12–14 devices.
func wdaBuildArgs(projectPath, destination, derivedData, teamID, wdaBundleID string, xcodeMajor int) []string {
	args := []string{
		"build-for-testing",
		"-project", projectPath,
		"-scheme", "WebDriverAgentRunner",
		"-destination", destination,
		"-derivedDataPath", derivedData,
		"-allowProvisioningUpdates",
		fmt.Sprintf("DEVELOPMENT_TEAM=%s", teamID),
		xcodecache.NoIndexStoreSetting,
	}
	if wdaBundleID != "" {
		args = append(args, fmt.Sprintf("PRODUCT_BUNDLE_IDENTIFIER=%s", wdaBundleID))
	}
	if xcodeMajor >= 27 {
		args = append(args, "IPHONEOS_DEPLOYMENT_TARGET="+wdaMinDeploymentTarget)
	}
	return args
}

// parseXcodeMajor reads the major version from `xcodebuild -version`
// ("Xcode 27.1\nBuild version …"); 0 when it cannot.
func parseXcodeMajor(out string) int {
	for _, line := range strings.Split(out, "\n") {
		rest, ok := strings.CutPrefix(strings.TrimSpace(line), "Xcode ")
		if !ok {
			continue
		}
		major, _, _ := strings.Cut(rest, ".")
		if n, err := strconv.Atoi(strings.TrimSpace(major)); err == nil {
			return n
		}
		return 0
	}
	return 0
}

// wdaBuildCacheName names a WebDriverAgent build's cache directory:
// sim-ios{version}-iphone for a simulator, device-ios{version}-team{teamID}
// for a real device (teamdefault without a team), plus -bundle{id} for a
// custom bundle id.
func wdaBuildCacheName(isSimulator bool, iosVersion, teamID, wdaBundleID string) string {
	var name string
	if isSimulator {
		name = fmt.Sprintf("sim-ios%s-iphone", iosVersion)
	} else {
		if teamID == "" {
			teamID = "default"
		}
		name = fmt.Sprintf("device-ios%s-team%s", iosVersion, teamID)
	}
	if wdaBundleID != "" {
		name += "-bundle" + wdaBundleID
	}
	return name
}

// resetSimulator shuts down then boots the given simulator. Used between
// retry attempts when xcodebuild stalls — a sim-daemon stuck in a bad
// state survives a plain xcodebuild kill, but a shutdown+boot cycle
// resets it without losing installed apps.
func resetSimulator(ctx context.Context, udid string) error {
	shutdownCmd := exec.CommandContext(ctx, "xcrun", "simctl", "shutdown", udid)
	if out, err := shutdownCmd.CombinedOutput(); err != nil {
		msg := strings.ToLower(strings.TrimSpace(string(out)))
		// Already shut down → fine.
		if !strings.Contains(msg, "shutdown") && !strings.Contains(msg, "current state:") {
			return fmt.Errorf("simctl shutdown: %w (%s)", err, msg)
		}
	}
	bootCmd := exec.CommandContext(ctx, "xcrun", "simctl", "boot", udid)
	if out, err := bootCmd.CombinedOutput(); err != nil {
		msg := strings.ToLower(strings.TrimSpace(string(out)))
		// Already booted → fine.
		if !strings.Contains(msg, "booted") && !strings.Contains(msg, "current state:") {
			return fmt.Errorf("simctl boot: %w (%s)", err, msg)
		}
	}
	// Block until boot completes; cap at 60s. Healthy sim boots in 5-15s.
	bootCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	_ = exec.CommandContext(bootCtx, "xcrun", "simctl", "bootstatus", udid, "-b").Run()
	return nil
}

// isSimulator checks if the device is a simulator.
func (r *Runner) isSimulator() (bool, error) {
	// Run simctl to check if this UDID is a simulator
	cmd := exec.Command("xcrun", "simctl", "list", "devices", "-j")
	output, err := cmd.Output()
	if err != nil {
		// If simctl fails, assume it might be a real device
		return false, nil
	}

	// Parse JSON to check if UDID exists in simulator list
	var data map[string]interface{}
	if err := json.Unmarshal(output, &data); err != nil {
		return false, err
	}

	devices, ok := data["devices"].(map[string]interface{})
	if !ok {
		return false, nil
	}

	// Check if our UDID appears in any runtime
	for _, deviceList := range devices {
		if list, ok := deviceList.([]interface{}); ok {
			for _, device := range list {
				if deviceMap, ok := device.(map[string]interface{}); ok {
					if udid, ok := deviceMap["udid"].(string); ok && udid == r.deviceUDID {
						return true, nil
					}
				}
			}
		}
	}

	return false, nil
}

// getIOSVersion returns the iOS version of the device.
func (r *Runner) getIOSVersion() (string, error) {
	if r.runtimeVersion != "" {
		return r.runtimeVersion, nil
	}
	// Try simctl first (for simulators)
	cmd := exec.Command("xcrun", "simctl", "list", "devices", "-j")
	output, err := cmd.Output()
	if err == nil {
		var data map[string]interface{}
		if err := json.Unmarshal(output, &data); err == nil {
			devices, ok := data["devices"].(map[string]interface{})
			if ok {
				for runtime, deviceList := range devices {
					if list, ok := deviceList.([]interface{}); ok {
						for _, device := range list {
							if deviceMap, ok := device.(map[string]interface{}); ok {
								if udid, ok := deviceMap["udid"].(string); ok && udid == r.deviceUDID {
									// Extract iOS version from runtime string
									// Example: "com.apple.CoreSimulator.SimRuntime.iOS-18-5" -> "18.5"
									parts := strings.Split(runtime, ".")
									if len(parts) > 0 {
										lastPart := parts[len(parts)-1]
										// iOS-18-5 -> 18.5
										version := strings.TrimPrefix(lastPart, "iOS-")
										version = strings.ReplaceAll(version, "-", ".")
										return version, nil
									}
								}
							}
						}
					}
				}
			}
		}
	}

	// For real devices, use go-ios to query the device
	entry, err := goios.GetDevice(r.deviceUDID)
	if err == nil {
		if values, err := goios.GetValues(entry); err == nil && values.Value.ProductVersion != "" {
			return values.Value.ProductVersion, nil
		}
	}

	// Fallback: use a generic version identifier
	return "unknown", nil
}

func (r *Runner) destination() string {
	_ = r.configureRuntime()
	// On Xcode 26 + iOS 26 simulators, xcodebuild's destination resolver
	// returns BOTH arm64 and x86_64 entries for the same UDID and warns
	// "Using the first of multiple matching destinations". The cached
	// xctestrun is built arm64-only on Apple Silicon hosts, so picking
	// the x86_64 variant leaves testmanagerd never spawning the test
	// bundle and `xcodebuild test-without-building` stalls past 90s
	// without ever emitting ServerURLHere. Pin platform + arch explicitly
	// so the resolver gets a single concrete destination.
	isSim, _ := r.isSimulator()
	if isSim {
		platform := "iOS"
		if r.IsTV() {
			platform = "tvOS"
		}
		return fmt.Sprintf("platform=%s Simulator,arch=%s,id=%s", platform, simulator.XcodebuildArch(runtime.GOARCH), r.deviceUDID)
	}
	if r.IsTV() {
		return fmt.Sprintf("platform=tvOS,id=%s", r.deviceUDID)
	}
	return fmt.Sprintf("platform=iOS,id=%s", r.deviceUDID)
}

func (r *Runner) derivedDataPath() string {
	return filepath.Join(r.buildDir, "DerivedData")
}

func (r *Runner) findXctestrun() (string, error) {
	pattern := filepath.Join(r.derivedDataPath(), "Build", "Products", "*.xctestrun")
	matches, _ := filepath.Glob(pattern)
	for _, m := range matches {
		if !xcodecache.IsRunXctestrun(m) {
			return m, nil
		}
	}
	return "", fmt.Errorf("no xctestrun file found in %s", filepath.Dir(pattern))
}

func (r *Runner) waitForStartup(logPath string, exit <-chan error) error {
	timeout := time.After(startupTimeout)
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()

	// Stall detection — if the log file isn't growing, xcodebuild is hung
	// (most commonly waiting on the Xcode 26 + iOS 26 sim destination
	// resolver). Bail early so the caller can kill + retry instead of
	// waiting the full 300s startupTimeout.
	var lastLogSize int64 = -1
	lastLogActivity := time.Now()

	for {
		select {
		case werr := <-exit:
			// xcodebuild exited before WDA became ready — WDA runs inside
			// the xcodebuild process, so this is always a failure even if
			// the log shows the ready marker. Report the real error from
			// the log instead of misdiagnosing the ensuing silence as a
			// stall (#118). checkLog may classify it as permanent
			// (`xcodebuild: error:`), which skips retries.
			content, _ := r.readAttemptLog(logPath)
			if cerr := r.checkLog(string(content), logPath); cerr != errNotReady && cerr != nil {
				return cerr
			}
			status := "exited unexpectedly (status 0)"
			if werr != nil {
				status = fmt.Sprintf("exited: %v", werr)
			}
			return fmt.Errorf(
				"xcodebuild %s before WDA became ready:\n%s\n\nFull log: %s",
				status, tailLog(logPath, 20), logPath,
			)
		case <-ticker.C:
			content, err := r.readAttemptLog(logPath)
			if err != nil {
				continue
			}
			if err := r.checkLog(string(content), logPath); err != errNotReady {
				var perm *permanentStartupError
				if errors.As(err, &perm) {
					return r.settledError(logPath, exit, len(content), err)
				}
				return err
			}
			// Did the file grow since last tick? If not for stallDetectWindow,
			// xcodebuild is stalled — surface as a retryable error.
			size := int64(len(content))
			if size != lastLogSize {
				lastLogSize = size
				lastLogActivity = time.Now()
			} else if time.Since(lastLogActivity) > stallDetectWindow {
				return fmt.Errorf(
					"xcodebuild stalled (no log output for %v):\n%s\n\nFull log: %s",
					stallDetectWindow.Round(time.Second), tailLog(logPath, 20), logPath,
				)
			}
		case <-timeout:
			return fmt.Errorf("WDA startup timeout (%s):\n%s\n\nFull log: %s", startupTimeout, tailLog(logPath, 20), logPath)
		}
	}
}

var errNotReady = fmt.Errorf("not ready")

// The wait for the rest of xcodebuild's failure once a poll has read its
// "xcodebuild: error:" line; variables for tests.
var (
	// errorSettleMax bounds the wait.
	errorSettleMax = 2 * time.Second
	// errorSettleQuiet is how long the log stops growing before the
	// failure counts as written.
	errorSettleQuiet = 200 * time.Millisecond
)

// settledError is the error for a failure whose "xcodebuild: error:" line
// a poll read, err being the one checkLog built from that read, whose
// length was size. xcodebuild writes the destination lists after that line,
// and a block longer than stderr's buffer goes out in several writes, so
// the poll can land before the "Ineligible destinations" block: the error
// would lack the reasons destinationFailure needs. It waits, at most
// errorSettleMax, for xcodebuild to exit or the log to stop growing for
// errorSettleQuiet, and builds the error again from a fresh read.
func (r *Runner) settledError(logPath string, exit <-chan error, size int, err error) error {
	deadline := time.NewTimer(errorSettleMax)
	defer deadline.Stop()
	quiet := time.NewTicker(errorSettleQuiet)
	defer quiet.Stop()
wait:
	for {
		select {
		case <-exit:
			break wait
		case <-deadline.C:
			break wait
		case <-quiet.C:
			content, rerr := r.readAttemptLog(logPath)
			if rerr == nil && len(content) == size {
				break wait
			}
			size = len(content)
		}
	}
	content, rerr := r.readAttemptLog(logPath)
	if rerr != nil {
		return err
	}
	if cerr := r.checkLog(string(content), logPath); cerr != errNotReady && cerr != nil {
		return cerr
	}
	return err
}

// readAttemptLog reads what the current start attempt wrote to logPath:
// the log from logStart on.
func (r *Runner) readAttemptLog(logPath string) ([]byte, error) {
	content, err := os.ReadFile(logPath)
	if err != nil {
		return nil, err
	}
	if r.logStart > 0 && r.logStart <= int64(len(content)) {
		content = content[r.logStart:]
	}
	return content, nil
}

func (r *Runner) checkLog(log, logPath string) error {
	// Success indicators
	if strings.Contains(log, "ServerURLHere") || strings.Contains(log, "WebDriverAgent") && strings.Contains(log, "started") {
		return nil
	}

	// Known errors
	if strings.Contains(log, "Developer App Certificate is not trusted") {
		return fmt.Errorf("certificate not trusted - trust it in Settings > General > VPN & Device Management")
	}
	if strings.Contains(log, "Code Sign error") {
		return fmt.Errorf("code signing failed - check your DEVELOPMENT_TEAM and provisioning profiles")
	}
	// Generic xcodebuild errors (bad -destination, missing runtime, …)
	// are deterministic configuration failures: surface the actual error
	// line, with xcodebuild's reasons for the phone's ineligible entries, and
	// skip the retry loop (#118).
	if line := xcodebuildError(log); line != "" {
		return &permanentStartupError{fmt.Errorf("%s\n\nFull log: %s", withIneligible(line, log, r.deviceUDID), logPath)}
	}
	if strings.Contains(log, "Testing failed:") {
		return fmt.Errorf("WDA failed:\n%s\n\nFull log: %s", tailLog(logPath, 20), logPath)
	}

	return errNotReady
}

// permanentStartupError marks startup failures that retrying cannot fix
// (bad -destination, missing simulator runtime, …). Start stops the retry
// loop as soon as it sees one instead of burning further attempts (#118).
type permanentStartupError struct{ err error }

func (e *permanentStartupError) Error() string { return e.err.Error() }
func (e *permanentStartupError) Unwrap() error { return e.err }

// xcodebuildError is the log's first line with an error of xcodebuild's own
// (a bad -destination, a missing runtime), "" when it has none.
func xcodebuildError(log string) string {
	return firstLineContaining(log, "xcodebuild: error:")
}

// firstLineContaining returns the first log line containing substr,
// trimmed, or "" when absent.
func firstLineContaining(log, substr string) string {
	for _, line := range strings.Split(log, "\n") {
		if strings.Contains(line, substr) {
			return strings.TrimSpace(line)
		}
	}
	return ""
}

// ineligibleReasons are the reasons xcodebuild gives under "Ineligible
// destinations" for the entries whose id is the destination's, id. They
// hold the cause that "Unable to find a destination matching" does not
// name: a phone unpaired or not trusted, with Developer Mode off, busy
// preparing for development, locked, or on an OS this Xcode does not
// support. xcodebuild lists there every device it knows for the scheme, so
// the other devices' entries, and the "Any iOS Device" placeholder, are
// left out: their states say nothing about this destination.
func ineligibleReasons(log, id string) []string {
	var out []string
	in := false
	for _, line := range strings.Split(log, "\n") {
		line = strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(line, "Ineligible destinations"):
			in = true
		case !in:
		case !strings.HasPrefix(line, "{"):
			in = false
		case !strings.EqualFold(entryID(line), id) || id == "":
		default:
			if _, reason, ok := strings.Cut(line, "error:"); ok {
				if reason = strings.TrimSpace(strings.TrimSuffix(reason, "}")); reason != "" {
					out = append(out, reason)
				}
			}
		}
	}
	return out
}

// entryID is the id field of an entry of xcodebuild's destination list,
// "{ platform:iOS, arch:arm64e, id:<id>, name:<name>, error:<reason> }",
// or "" when it has none.
func entryID(entry string) string {
	for _, sep := range []string{"{ id:", ", id:"} {
		if _, rest, ok := strings.Cut(entry, sep); ok {
			if end := strings.IndexAny(rest, ",}"); end >= 0 {
				rest = rest[:end]
			}
			return strings.TrimSpace(rest)
		}
	}
	return ""
}

// withIneligible is xcodebuild's error line followed by one "Ineligible
// destination: <reason>" line per reason log gives for the destination id,
// so the caller sees why the destination could not be used.
func withIneligible(line, log, id string) string {
	for _, r := range ineligibleReasons(log, id) {
		line += "\nIneligible destination: " + r
	}
	return line
}

func tailLog(path string, lines int) string {
	content, err := os.ReadFile(path)
	if err != nil {
		return fmt.Sprintf("(could not read log: %s)", err)
	}
	allLines := strings.Split(string(content), "\n")
	if len(allLines) <= lines {
		return string(content)
	}
	return strings.Join(allLines[len(allLines)-lines:], "\n")
}
