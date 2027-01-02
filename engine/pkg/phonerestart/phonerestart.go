// Package phonerestart restarts one phone and follows it until it is back.
//
// A command that exits 0 proves nothing, so Restart reports only what it saw:
// that a route took the command, that the phone left, that it is listed again
// and answers. It asks about that phone alone and runs no discovery. Every
// call has a bound, also one into go-ios, which takes no context: such a call
// that hangs is left behind, and the same one is not made for that phone
// again before it has ended.
package phonerestart

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/danielpaulus/go-ios/ios/diagnostics"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

// What Restart sees of a phone, in this order.
const (
	SeenSent     = "sent"     // a route took the command
	SeenLeft     = "left"     // it left usbmux or adb, or has booted since
	SeenReturned = "returned" // it is listed again and answers
)

// ErrNotSent is a restart that no route could deliver.
var ErrNotSent = errors.New("no restart command reached it")

// ErrStayed is a phone that took the command and is still there.
var ErrStayed = errors.New("it took the command and did not restart")

// The bounds of a single call, in real time. Variables for tests.
var (
	commandsMax = time.Minute      // every route together
	routeMax    = 30 * time.Second // one route
	askMax      = 5 * time.Second  // one question, or one look at a list
	passcodeMax = 10 * time.Second // one passcode reading
	answerMax   = 10 * time.Second // one sign of life
)

// The waits, on the runner's clock.
const (
	leaveMax  = 90 * time.Second // from sent until it left
	returnMax = 5 * time.Minute  // from sent until it is back and answers
	pollEvery = time.Second      // a look at usbmux's or adb's list
	askEvery  = 5 * time.Second  // a question to the phone once it is listed
	// unlockMax is how long a phone that has returned may pass through the
	// locked state of its boot before it counts as waiting for somebody.
	unlockMax = 30 * time.Second
)

// Phone is the phone to restart: an iPhone or iPad by its UDID, or an
// Android phone by its adb serial.
type Phone struct {
	ID      string
	Android bool
}

// Ways are the ways to a phone.
type Ways struct {
	Devicectl func(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error)
	// Relay asks an iPhone's diagnostics relay to restart it.
	Relay func(udid string) error
	// Lockdown is one value of an iPhone's lockdown, in a paired session.
	Lockdown func(udid, key string) (any, error)
	USB      func() (goios.DeviceList, error)
	ADB      func(ctx context.Context, args ...string) (string, error)
	// Now and Sleep are the clock of the waits; the bound of a single call
	// is real time.
	Now   func() time.Time
	Sleep func(ctx context.Context, d time.Duration) error
}

// Real are the ways of this computer.
func Real() Ways {
	return Ways{
		Devicectl: func(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error) {
			return core.RunDevicectlJSON(ctx, timeout, args...)
		},
		Relay: func(udid string) error {
			device, err := goios.GetDevice(udid)
			if err != nil {
				return err
			}
			return diagnostics.Reboot(device)
		},
		Lockdown: lockdownValue,
		USB:      goios.ListDevices,
		ADB:      adb,
		Now:      time.Now,
		Sleep:    Sleep,
	}
}

func lockdownValue(udid, key string) (any, error) {
	device, err := goios.GetDevice(udid)
	if err != nil {
		return nil, err
	}
	conn, err := goios.ConnectLockdownWithSession(device)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	return conn.GetValue(key)
}

// adb runs adb, its error with what adb said.
func adb(ctx context.Context, args ...string) (string, error) {
	var stdout, stderr strings.Builder
	cmd := exec.CommandContext(ctx, "adb", args...)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	// A server that adb starts must not hold its output open past the bound.
	cmd.WaitDelay = 500 * time.Millisecond
	err := cmd.Run()
	switch {
	case err == nil:
	case ctx.Err() != nil:
		err = fmt.Errorf("adb %s did not answer in time", args[len(args)-1])
	default:
		if said := strings.TrimSpace(stderr.String()); said != "" {
			err = fmt.Errorf("%w: %s", err, said)
		}
	}
	return stdout.String(), err
}

// Sleep waits d, or until ctx ends.
func Sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Runner restarts phones and asks them what a restart leaves open.
type Runner struct {
	ways Ways

	mu sync.Mutex
	// busy are the calls without a context that have not ended, by what
	// they are and the phone.
	busy map[string]bool
}

// New is a Runner over ways.
func New(ways Ways) *Runner { return &Runner{ways: ways, busy: map[string]bool{}} }

// alone runs f, which takes no context, for at most max. While an earlier f
// of the same what and id has not ended it runs nothing and fails.
func (r *Runner) alone(ctx context.Context, what, id string, max time.Duration, f func() error) error {
	key := what + " " + id
	r.mu.Lock()
	if r.busy[key] {
		r.mu.Unlock()
		return fmt.Errorf("%s: an earlier call has not ended", what)
	}
	r.busy[key] = true
	r.mu.Unlock()
	done := make(chan error, 1)
	go func() {
		err := f()
		r.mu.Lock()
		delete(r.busy, key)
		r.mu.Unlock()
		done <- err
	}()
	t := time.NewTimer(max)
	defer t.Stop()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("%s: %w", what, err)
		}
		return nil
	case <-t.C:
		return fmt.Errorf("%s did not answer within %v", what, max)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Restart restarts p and follows it until it is back and answers. It calls
// seen with SeenSent, SeenLeft and SeenReturned as each is seen. Its error
// says what ended it earlier; it is ErrNotSent or ErrStayed for those.
func (r *Runner) Restart(ctx context.Context, p Phone, seen func(string)) error {
	before, err := r.send(ctx, p)
	if err != nil {
		return err
	}
	seen(SeenSent)
	return r.follow(ctx, p, before, seen)
}

// send delivers the command by one route after another, and returns how the
// phone was before it.
func (r *Runner) send(ctx context.Context, p Phone) (state, error) {
	ctx, cancel := context.WithTimeout(ctx, commandsMax)
	defer cancel()
	var before state
	type route struct {
		name string
		run  func() error
	}
	var routes []route
	if p.Android {
		before.boot, _, _ = r.boot(ctx, p.ID)
		routes = []route{{"adb reboot", func() error {
			actx, cancel := context.WithTimeout(ctx, routeMax)
			defer cancel()
			_, err := r.ways.ADB(actx, "-s", p.ID, "reboot")
			return err
		}}}
	} else {
		before, _ = r.listed(ctx, p)
		routes = []route{{"devicectl", func() error {
			_, err := r.ways.Devicectl(ctx, routeMax, "device", "reboot", "--device", p.ID)
			return err
		}}, {"", func() error { // alone names it
			return r.alone(ctx, "the diagnostics relay", p.ID, routeMax, func() error { return r.ways.Relay(p.ID) })
		}}}
	}
	var failed []string
	for _, route := range routes {
		err := route.run()
		if err == nil {
			return before, nil
		}
		text := strings.Join(strings.Fields(err.Error()), " ")
		if route.name != "" && !strings.HasPrefix(text, route.name) {
			text = route.name + ": " + text
		}
		failed = append(failed, text)
	}
	return before, fmt.Errorf("%w: %s", ErrNotSent, strings.Join(failed, "; "))
}

// state is how a phone is listed.
type state struct {
	listed bool
	conn   int    // an iPhone's usbmux DeviceID, new each time it attaches
	boot   string // an Android phone's boot_id
}

// listed looks for p in usbmux's or adb's own list. An Android phone is
// listed while adb has it in any state; answering (Attached) is another
// question.
func (r *Runner) listed(ctx context.Context, p Phone) (state, error) {
	if p.Android {
		s, err := r.adbState(ctx, p.ID)
		return state{listed: s != ""}, err
	}
	var s state
	var found goios.DeviceList
	err := r.alone(ctx, "usbmux", p.ID, askMax, func() error {
		list, err := r.ways.USB()
		found = list
		return err
	})
	if err != nil {
		return s, err
	}
	for _, d := range found.DeviceList {
		// A paired phone may be listed on the network too: its cable goes
		// first.
		if d.Properties.SerialNumber == p.ID && (!s.listed || d.Properties.ConnectionType == "USB") {
			s = state{listed: true, conn: d.DeviceID}
		}
	}
	return s, nil
}

// adbState is the state adb lists serial in, "" when it does not.
func (r *Runner) adbState(ctx context.Context, serial string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, askMax)
	defer cancel()
	out, err := r.ways.ADB(ctx, "devices")
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(out, "\n") {
		if f := strings.Fields(line); len(f) > 1 && f[0] == serial {
			return f[1], nil
		}
	}
	return "", nil
}

// follow waits for p, sent its command, to leave and to come back.
func (r *Runner) follow(ctx context.Context, p Phone, before state, seen func(string)) error {
	sent := r.ways.Now()
	left := false
	leave := func() {
		if !left {
			left = true
			seen(SeenLeft)
		}
	}
	nextAsk := sent
	// why is what keeps a phone that left from being back.
	why := "it is not listed"
	for {
		if err := r.ways.Sleep(ctx, pollEvery); err != nil {
			return err
		}
		now, err := r.listed(ctx, p)
		if err == nil {
			if !now.listed || before.listed && now.conn != before.conn {
				leave()
			}
			if !now.listed {
				why = "it is not listed"
			}
		} // a look that failed says nothing of the phone
		if at := r.ways.Now(); err == nil && now.listed && (left || p.Android) && !at.Before(nextAsk) {
			nextAsk = at.Add(askEvery)
			back, booted, reason := r.answers(ctx, p, before)
			if booted {
				leave()
			}
			if back && left {
				seen(SeenReturned)
				return nil
			}
			why = reason
		}
		switch waited := r.ways.Now().Sub(sent); {
		case !left && waited >= leaveMax:
			return ErrStayed
		case waited >= returnMax:
			return fmt.Errorf("it was not back within %v: %s", returnMax, why)
		}
	}
}

// answers asks listed phone p whether it is back: an iPhone by a lockdown
// value, an Android phone by a boot that has completed and is not the one
// before. booted says that it has booted since; why, what it lacks.
func (r *Runner) answers(ctx context.Context, p Phone, before state) (back, booted bool, why string) {
	if !p.Android {
		err := r.alone(ctx, "lockdown", p.ID, askMax, func() error {
			_, err := r.ways.Lockdown(p.ID, "ProductVersion")
			return err
		})
		if err != nil {
			return false, false, err.Error()
		}
		return true, false, ""
	}
	boot, completed, err := r.boot(ctx, p.ID)
	switch {
	case err != nil:
		return false, false, err.Error()
	case boot != "" && boot == before.boot:
		return false, false, "it still runs the boot from before the restart"
	case !completed:
		return false, boot != "" && before.boot != "", "its boot has not completed"
	}
	return true, boot != "" && before.boot != "", ""
}

// boot is an Android phone's boot_id, and whether that boot has completed.
func (r *Runner) boot(ctx context.Context, serial string) (id string, completed bool, err error) {
	id, done, err := r.two(ctx, serial, "cat /proc/sys/kernel/random/boot_id", "getprop sys.boot_completed")
	return phonestate.BootID(id), strings.TrimSpace(done) == "1", err
}

// between separates the answers of two commands in one adb shell.
const between = "--mason--"

// two runs two commands in one adb shell, whose own failures do not count.
func (r *Runner) two(ctx context.Context, serial, first, second string) (a, b string, err error) {
	ctx, cancel := context.WithTimeout(ctx, askMax)
	defer cancel()
	out, err := r.ways.ADB(ctx, "-s", serial, "shell", first+" 2>/dev/null; echo "+between+"; "+second+" 2>/dev/null; true")
	if err != nil {
		return "", "", err
	}
	a, b, _ = strings.Cut(out, between)
	return a, b, nil
}

// Unlocked asks an Android phone whether it has been unlocked since it
// booted.
func (r *Runner) Unlocked(ctx context.Context, serial string) (phonestate.Unlock, error) {
	user, ce, err := r.two(ctx, serial, "am get-started-user-state 0", "getprop sys.user.0.ce_available")
	if err != nil {
		return phonestate.UnlockUnknown, err
	}
	return phonestate.AndroidUnlock(user, ce), nil
}

// Attached reports whether adb lists an Android phone as one that works.
func (r *Runner) Attached(ctx context.Context, serial string) bool {
	s, err := r.adbState(ctx, serial)
	return err == nil && s == "device"
}

// Answers asks an Android phone's adb shell for a sign of life.
func (r *Runner) Answers(ctx context.Context, serial string) error {
	ctx, cancel := context.WithTimeout(ctx, answerMax)
	defer cancel()
	_, err := r.ways.ADB(ctx, "-s", serial, "shell", "true")
	return err
}

// Reconnect has adb make its connection to an Android phone anew.
func (r *Runner) Reconnect(ctx context.Context, serial string) error {
	ctx, cancel := context.WithTimeout(ctx, routeMax)
	defer cancel()
	_, err := r.ways.ADB(ctx, "-s", serial, "reconnect")
	return err
}

// Passcode reads whether p has a passcode.
func (r *Runner) Passcode(ctx context.Context, p Phone) (phonestate.Passcode, error) {
	if p.Android {
		ctx, cancel := context.WithTimeout(ctx, passcodeMax)
		defer cancel()
		dump, err := r.ways.ADB(ctx, "-s", p.ID, "shell", "dumpsys lock_settings")
		if err != nil {
			return phonestate.PasscodeUnknown, err
		}
		return phonestate.AndroidPasscode(dump), nil
	}
	answer := make(chan any, 1)
	err := r.alone(ctx, "lockdown's passcode", p.ID, passcodeMax, func() error {
		v, err := r.ways.Lockdown(p.ID, "PasswordProtected")
		answer <- v
		return err
	})
	if err != nil {
		return phonestate.PasscodeUnknown, err
	}
	return phonestate.LockdownPasscode(<-answer), nil
}

// Now is the time on the runner's clock.
func (r *Runner) Now() time.Time { return r.ways.Now() }

// AwaitUnlock asks an Android phone that has returned whether it is unlocked,
// for unlockMax and no longer than it had to return from its restart, sent at
// sent. It answers UnlockDone at once; UnlockWaiting for a phone that was
// read as locked, and UnlockUnknown for one whose Android has no such state,
// at the end; and the error of a phone whose shell fails then.
func (r *Runner) AwaitUnlock(ctx context.Context, serial string, sent time.Time) (phonestate.Unlock, error) {
	end := r.ways.Now().Add(unlockMax)
	if last := sent.Add(returnMax); last.Before(end) {
		end = last
	}
	locked := false
	for {
		answer, err := r.Unlocked(ctx, serial)
		switch answer {
		case phonestate.UnlockDone:
			return answer, nil
		case phonestate.UnlockWaiting:
			locked = true
		}
		if !r.ways.Now().Add(askEvery).Before(end) {
			switch {
			case err != nil:
				return phonestate.UnlockUnknown, err
			case locked:
				return phonestate.UnlockWaiting, nil
			}
			return phonestate.UnlockUnknown, nil
		}
		if err := r.ways.Sleep(ctx, askEvery); err != nil {
			return phonestate.UnlockUnknown, err
		}
	}
}
