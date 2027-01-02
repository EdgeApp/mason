package phonerestart

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

const (
	testUDID   = "00008030-TEST"
	testSerial = "TESTSERIAL1"
)

// fakePhone is a phone on a clock of its own: each call says what it answers
// at that time since the command was sent.
type fakePhone struct {
	mu    sync.Mutex
	now   time.Time
	start time.Time

	devicectl, relay func() error
	conn             func(at time.Duration) (id int, listed bool, err error) // usbmux
	lockdown         func(at time.Duration) (any, error)
	adb              func(at time.Duration, cmd string) (string, error)

	calls []string
	seen  []string
}

func (f *fakePhone) at() time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.now.Sub(f.start)
}

func (f *fakePhone) note(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
}

func (f *fakePhone) count(call string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if strings.HasPrefix(c, call) {
			n++
		}
	}
	return n
}

func newFakePhone() *fakePhone {
	t := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	return &fakePhone{now: t, start: t}
}

func (f *fakePhone) runner() *Runner {
	return New(Ways{
		Devicectl: func(_ context.Context, _ time.Duration, args ...string) ([]byte, error) {
			f.note("devicectl " + strings.Join(args, " "))
			return nil, f.devicectl()
		},
		Relay: func(udid string) error {
			f.note("relay " + udid)
			return f.relay()
		},
		USB: func() (goios.DeviceList, error) {
			f.note("usbmux")
			id, on, err := f.conn(f.at())
			var l goios.DeviceList
			other := goios.DeviceEntry{DeviceID: 99}
			other.Properties.SerialNumber, other.Properties.ConnectionType = "OTHER", "USB"
			l.DeviceList = append(l.DeviceList, other)
			if on {
				for _, kind := range []string{"Network", "USB"} {
					d := goios.DeviceEntry{DeviceID: id}
					if kind == "Network" {
						d.DeviceID = 50 // its entry on the network stays the same
					}
					d.Properties.SerialNumber, d.Properties.ConnectionType = testUDID, kind
					l.DeviceList = append(l.DeviceList, d)
				}
			}
			return l, err
		},
		Lockdown: func(udid, key string) (any, error) {
			f.note("lockdown " + udid + " " + key)
			return f.lockdown(f.at())
		},
		ADB: func(ctx context.Context, args ...string) (string, error) {
			cmd := strings.Join(args, " ")
			f.note("adb " + cmd)
			out, err := f.adb(f.at(), cmd)
			if errors.Is(err, errHang) {
				<-ctx.Done()
				return "", ctx.Err()
			}
			return out, err
		},
		Now: func() time.Time { f.mu.Lock(); defer f.mu.Unlock(); return f.now },
		Sleep: func(ctx context.Context, d time.Duration) error {
			f.mu.Lock()
			f.now = f.now.Add(d)
			f.mu.Unlock()
			return ctx.Err()
		},
	})
}

var errHang = errors.New("hang")

func (f *fakePhone) restart(p Phone) error {
	return f.runner().Restart(context.Background(), p, func(s string) { f.seen = append(f.seen, s) })
}

func wantSeen(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("seen %v, want %v", got, want)
	}
}

func wantErr(t *testing.T, err error, want ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("no error, want %q", want)
	}
	for _, w := range want {
		if !strings.Contains(err.Error(), w) {
			t.Errorf("error %q lacks %q", err, w)
		}
	}
}

func quick(t *testing.T) {
	r, a, p := routeMax, askMax, passcodeMax
	t.Cleanup(func() { routeMax, askMax, passcodeMax = r, a, p })
	routeMax, askMax, passcodeMax = 50*time.Millisecond, 50*time.Millisecond, 50*time.Millisecond
}

// iPhone is a phone that devicectl restarts: away from 5 to 30 s, and
// answering from 40 s.
func iPhone() *fakePhone {
	f := newFakePhone()
	f.devicectl = func() error { return nil }
	f.relay = func() error { return nil }
	f.conn = func(at time.Duration) (int, bool, error) {
		switch {
		case at < 5*time.Second:
			return 1, true, nil
		case at < 30*time.Second:
			return 0, false, nil
		}
		return 2, true, nil
	}
	f.lockdown = func(at time.Duration) (any, error) {
		if at < 40*time.Second {
			return nil, errors.New("not yet")
		}
		return "26.6", nil
	}
	return f
}

// android is a phone that leaves adb from 5 to 30 s, answers with a new boot
// from then on, and has completed it at 50 s.
func android() *fakePhone {
	f := newFakePhone()
	f.adb = func(at time.Duration, cmd string) (string, error) {
		away := at >= 5*time.Second && at < 30*time.Second
		switch {
		case cmd == "devices" && away:
			return "List of devices attached\nOTHER\tdevice\n", nil
		case cmd == "devices":
			return "List of devices attached\nOTHER\tdevice\n" + testSerial + "\tdevice\n", nil
		case strings.HasSuffix(cmd, " reboot"):
			return "", nil
		case strings.Contains(cmd, "boot_id"):
			if away {
				return "", errors.New("device not found")
			}
			if at < 5*time.Second {
				return bootOf("a", true), nil
			}
			return bootOf("b", at >= 50*time.Second), nil
		}
		return "", fmt.Errorf("unexpected %q", cmd)
	}
	return f
}

func bootOf(c string, completed bool) string {
	done := ""
	if completed {
		done = "1"
	}
	return strings.Repeat(c, 8) + "-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n" + between + "\n" + done + "\n"
}

func TestRestart_IPhone(t *testing.T) {
	f := iPhone()
	if err := f.restart(Phone{ID: testUDID}); err != nil {
		t.Fatal(err)
	}
	wantSeen(t, f.seen, SeenSent, SeenLeft, SeenReturned)
	if f.calls[1] != "devicectl device reboot --device "+testUDID || f.count("relay") != 0 {
		t.Errorf("sent by %v", f.calls[:3])
	}
	// Listed from 30 s, it is asked every 5 s, not every second.
	if n := f.count("lockdown"); n < 2 || n > 4 {
		t.Errorf("asked %d times", n)
	}
	for _, c := range f.calls {
		if c != "usbmux" && !strings.Contains(c, testUDID) {
			t.Errorf("asked %q, which is not about the phone", c)
		}
	}
}

func TestRestart_RelayWhenDevicectlCannot(t *testing.T) {
	f := iPhone()
	f.devicectl = func() error { return errors.New("devicectl: could not connect") }
	if err := f.restart(Phone{ID: testUDID}); err != nil {
		t.Fatal(err)
	}
	if f.count("relay "+testUDID) != 1 {
		t.Errorf("calls %v", f.calls)
	}
	wantSeen(t, f.seen, SeenSent, SeenLeft, SeenReturned)
}

func TestRestart_NotSent(t *testing.T) {
	f := iPhone()
	f.devicectl = func() error { return errors.New("could not\nconnect") }
	f.relay = func() error { return errors.New("no relay") }
	err := f.restart(Phone{ID: testUDID})
	wantErr(t, err, "devicectl: could not connect", "the diagnostics relay: no relay")
	if !errors.Is(err, ErrNotSent) {
		t.Errorf("%v is not ErrNotSent", err)
	}
	wantSeen(t, f.seen)

	a := android()
	works := a.adb
	a.adb = func(at time.Duration, cmd string) (string, error) {
		if strings.HasSuffix(cmd, " reboot") {
			return "", errors.New("device offline")
		}
		return works(at, cmd)
	}
	err = a.restart(Phone{ID: testSerial, Android: true})
	wantErr(t, err, "adb reboot: device offline")
	if !errors.Is(err, ErrNotSent) {
		t.Errorf("%v is not ErrNotSent", err)
	}
}

// A relay call that hangs is left behind at its bound, and none is made
// beside it.
func TestRestart_HungRelayIsNotAskedTwice(t *testing.T) {
	quick(t)
	f := iPhone()
	f.devicectl = func() error { return errors.New("no") }
	release := make(chan struct{})
	f.relay = func() error { <-release; return nil }
	r := f.runner()
	seen := func(string) {}
	wantErr(t, r.Restart(context.Background(), Phone{ID: testUDID}, seen), "the diagnostics relay did not answer within")
	wantErr(t, r.Restart(context.Background(), Phone{ID: testUDID}, seen), "the diagnostics relay: an earlier call has not ended")
	if n := f.count("relay"); n != 1 {
		t.Errorf("%d relay calls", n)
	}
	close(release)
	for end := time.Now().Add(5 * time.Second); f.count("relay") < 2; {
		_ = r.Restart(context.Background(), Phone{ID: testUDID}, seen)
		if time.Now().After(end) {
			t.Fatal("the relay is never asked again")
		}
	}
}

func TestRestart_HungADB(t *testing.T) {
	quick(t)
	f := android()
	f.adb = func(time.Duration, string) (string, error) { return "", errHang }
	err := f.restart(Phone{ID: testSerial, Android: true})
	if !errors.Is(err, ErrNotSent) {
		t.Fatalf("%v", err)
	}
}

func TestRestart_Stayed(t *testing.T) {
	f := iPhone()
	f.conn = func(time.Duration) (int, bool, error) { return 1, true, nil }
	if err := f.restart(Phone{ID: testUDID}); !errors.Is(err, ErrStayed) {
		t.Fatalf("%v", err)
	}
	wantSeen(t, f.seen, SeenSent)
	if f.at() != leaveMax {
		t.Errorf("gave up after %v", f.at())
	}

	a := android()
	a.adb = func(_ time.Duration, cmd string) (string, error) {
		if cmd == "devices" {
			return testSerial + "\toffline\n", nil // it is not gone for that
		}
		return bootOf("a", true), nil
	}
	if err := a.restart(Phone{ID: testSerial, Android: true}); !errors.Is(err, ErrStayed) {
		t.Fatalf("%v", err)
	}
	wantSeen(t, a.seen, SeenSent)
}

// A usbmux that does not answer, or fails, does not say that the phone left.
func TestRestart_FailedListingIsNoDeparture(t *testing.T) {
	f := iPhone()
	f.conn = func(at time.Duration) (int, bool, error) {
		if at == 0 {
			return 1, true, nil
		}
		return 0, false, errors.New("usbmuxd is gone")
	}
	if err := f.restart(Phone{ID: testUDID}); !errors.Is(err, ErrStayed) {
		t.Fatalf("%v", err)
	}
}

func TestRestart_NotBack(t *testing.T) {
	f := iPhone()
	f.conn = func(at time.Duration) (int, bool, error) { return 1, at < 5*time.Second, nil }
	wantErr(t, f.restart(Phone{ID: testUDID}), "it was not back within 5m0s", "it is not listed")
	wantSeen(t, f.seen, SeenSent, SeenLeft)
	if f.at() != returnMax {
		t.Errorf("gave up after %v", f.at())
	}

	f = iPhone()
	f.lockdown = func(time.Duration) (any, error) { return nil, errors.New("password protected") }
	wantErr(t, f.restart(Phone{ID: testUDID}), "password protected")
}

// A departure between two looks shows in usbmux's new DeviceID.
func TestRestart_UnseenDepartureIPhone(t *testing.T) {
	f := iPhone()
	f.conn = func(at time.Duration) (int, bool, error) {
		if at < 5*time.Second {
			return 1, true, nil
		}
		return 2, true, nil
	}
	if err := f.restart(Phone{ID: testUDID}); err != nil {
		t.Fatal(err)
	}
	wantSeen(t, f.seen, SeenSent, SeenLeft, SeenReturned)
}

func TestRestart_Android(t *testing.T) {
	f := android()
	if err := f.restart(Phone{ID: testSerial, Android: true}); err != nil {
		t.Fatal(err)
	}
	wantSeen(t, f.seen, SeenSent, SeenLeft, SeenReturned)
	if f.at() < 50*time.Second {
		t.Errorf("returned at %v, before its boot had completed", f.at())
	}
	for _, c := range f.calls {
		if c != "adb devices" && !strings.HasPrefix(c, "adb -s "+testSerial+" ") {
			t.Errorf("asked %q, which is not about the phone", c)
		}
	}
}

// A newer boot is a departure that no look saw.
func TestRestart_UnseenDepartureAndroid(t *testing.T) {
	f := android()
	f.adb = func(at time.Duration, cmd string) (string, error) {
		switch {
		case cmd == "devices":
			return testSerial + "\tdevice\n", nil
		case at < 10*time.Second:
			return bootOf("a", true), nil
		}
		return bootOf("b", at >= 30*time.Second), nil
	}
	if err := f.restart(Phone{ID: testSerial, Android: true}); err != nil {
		t.Fatal(err)
	}
	wantSeen(t, f.seen, SeenSent, SeenLeft, SeenReturned)
}

// A phone that only lost its connection still runs its old boot.
func TestRestart_SameBootIsNotBack(t *testing.T) {
	f := android()
	works := f.adb
	f.adb = func(at time.Duration, cmd string) (string, error) {
		if strings.Contains(cmd, "boot_id") {
			return bootOf("a", true), nil
		}
		return works(at, cmd)
	}
	wantErr(t, f.restart(Phone{ID: testSerial, Android: true}), "still runs the boot from before")
	wantSeen(t, f.seen, SeenSent, SeenLeft)
}

func TestRestart_Cancelled(t *testing.T) {
	f := iPhone()
	ctx, cancel := context.WithCancel(context.Background())
	err := f.runner().Restart(ctx, Phone{ID: testUDID}, func(s string) {
		if s == SeenLeft {
			cancel()
		}
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("%v", err)
	}
}

func unlockAnswer(user, ce string) string { return user + "\n" + between + "\n" + ce + "\n" }

func TestAwaitUnlock(t *testing.T) {
	locked, open := unlockAnswer("RUNNING_LOCKED", "false"), unlockAnswer("RUNNING_UNLOCKED", "true")
	for name, tc := range map[string]struct {
		answer func(at time.Duration) (string, error)
		want   phonestate.Unlock
		err    bool
		after  time.Duration
	}{
		"unlocked at once": {func(time.Duration) (string, error) { return open, nil }, phonestate.UnlockDone, false, 0},
		"locked for a moment": {func(at time.Duration) (string, error) {
			if at < 12*time.Second {
				return locked, nil
			}
			return open, nil
		}, phonestate.UnlockDone, false, 15 * time.Second},
		"locked": {func(time.Duration) (string, error) { return locked, nil }, phonestate.UnlockWaiting, false, 25 * time.Second},
		"locked, then no answer": {func(at time.Duration) (string, error) {
			if at < 5*time.Second {
				return locked, nil
			}
			return unlockAnswer("", ""), nil
		}, phonestate.UnlockWaiting, false, 25 * time.Second},
		"no such state": {func(time.Duration) (string, error) { return unlockAnswer("", ""), nil }, phonestate.UnlockUnknown, false, 25 * time.Second},
		"no shell":      {func(time.Duration) (string, error) { return "", errors.New("offline") }, phonestate.UnlockUnknown, true, 25 * time.Second},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakePhone()
			f.adb = func(at time.Duration, _ string) (string, error) { return tc.answer(at) }
			r := f.runner()
			got, err := r.AwaitUnlock(context.Background(), testSerial, r.Now())
			if got != tc.want || (err != nil) != tc.err {
				t.Errorf("%v %v", got, err)
			}
			if f.at() != tc.after {
				t.Errorf("answered after %v, want %v", f.at(), tc.after)
			}
		})
	}
	// Late in the time it had to return, no longer than that.
	f := newFakePhone()
	f.adb = func(time.Duration, string) (string, error) { return locked, nil }
	r := f.runner()
	if got, _ := r.AwaitUnlock(context.Background(), testSerial, r.Now().Add(-returnMax+7*time.Second)); got != phonestate.UnlockWaiting || f.at() > 7*time.Second {
		t.Errorf("%v after %v", got, f.at())
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := f.runner().AwaitUnlock(ctx, testSerial, r.Now()); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
}

func TestPasscode(t *testing.T) {
	quick(t)
	f := newFakePhone()
	var answer any = true
	var fail error
	f.lockdown = func(time.Duration) (any, error) { return answer, fail }
	r := f.runner()
	got, err := r.Passcode(context.Background(), Phone{ID: testUDID})
	if want := phonestate.LockdownPasscode(true); got != want || err != nil {
		t.Errorf("%v %v, want %v", got, err, want)
	}
	if f.count("lockdown "+testUDID+" PasswordProtected") != 1 {
		t.Errorf("calls %v", f.calls)
	}
	fail = errors.New("no session")
	if got, err := r.Passcode(context.Background(), Phone{ID: testUDID}); got != phonestate.PasscodeUnknown || err == nil {
		t.Errorf("%v %v", got, err)
	}
	// One that hangs ends at its bound.
	release := make(chan struct{})
	defer close(release)
	f.lockdown = func(time.Duration) (any, error) { <-release; return nil, nil }
	_, err = r.Passcode(context.Background(), Phone{ID: testUDID})
	wantErr(t, err, "did not answer within")

	f.adb = func(_ time.Duration, cmd string) (string, error) {
		if cmd != "-s "+testSerial+" shell dumpsys lock_settings" {
			t.Errorf("asked %q", cmd)
		}
		return "", nil
	}
	if got, err := r.Passcode(context.Background(), Phone{ID: testSerial, Android: true}); err != nil || got != phonestate.AndroidPasscode("") {
		t.Errorf("%v %v", got, err)
	}
	f.adb = func(time.Duration, string) (string, error) { return "", errHang }
	if got, err := r.Passcode(context.Background(), Phone{ID: testSerial, Android: true}); err == nil || got != phonestate.PasscodeUnknown {
		t.Errorf("%v %v", got, err)
	}
}

func TestAlone_Concurrent(t *testing.T) {
	r := New(Ways{})
	release := make(chan struct{})
	var ran atomic.Int32
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = r.alone(context.Background(), "x", "P", 20*time.Millisecond, func() error { ran.Add(1); <-release; return nil })
		}()
	}
	wg.Wait()
	if ran.Load() != 1 {
		t.Errorf("%d ran at once", ran.Load())
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := r.alone(ctx, "x", "OTHER", time.Minute, func() error { <-release; return nil }); !errors.Is(err, context.Canceled) {
		t.Errorf("%v", err)
	}
	close(release)
}

// The real adb call says what adb said, and ends at its bound.
func TestADB(t *testing.T) {
	dir := t.TempDir()
	script := "#!/bin/sh\ncase \"$*\" in\nhang) sleep 30 ;;\nfail) echo 'error: device offline' >&2; exit 1 ;;\nquiet) exit 3 ;;\n*) echo \"ran $*\" ;;\nesac\n"
	if err := os.WriteFile(filepath.Join(dir, "adb"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":/bin:/usr/bin")
	w := Real()
	if out, err := w.ADB(context.Background(), "-s", "X", "devices"); err != nil || out != "ran -s X devices\n" {
		t.Errorf("%q %v", out, err)
	}
	_, err := w.ADB(context.Background(), "fail")
	wantErr(t, err, "error: device offline")
	_, err = w.ADB(context.Background(), "quiet")
	wantErr(t, err, "exit status 3")
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_, err = w.ADB(ctx, "hang")
	wantErr(t, err, "did not answer in time")
}

// Sleep ends with its context.
func TestSleep(t *testing.T) {
	if err := Sleep(context.Background(), time.Millisecond); err != nil {
		t.Error(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Sleep(ctx, time.Hour); err == nil {
		t.Error("slept on")
	}
}

func TestAnswersAndReconnect(t *testing.T) {
	prev := answerMax
	answerMax = 20 * time.Millisecond
	t.Cleanup(func() { answerMax = prev })
	f := newFakePhone()
	var fails error
	f.adb = func(time.Duration, string) (string, error) { return "", fails }
	r := f.runner()
	if err := r.Answers(context.Background(), testSerial); err != nil {
		t.Errorf("a shell that works: %v", err)
	}
	fails = errHang
	if err := r.Answers(context.Background(), testSerial); err == nil {
		t.Error("a shell that hangs answers")
	}
	fails = errors.New("device offline")
	if err := r.Reconnect(context.Background(), testSerial); err == nil {
		t.Error("a failed reconnect is no error")
	}
	if want := []string{"adb -s TESTSERIAL1 shell true", "adb -s TESTSERIAL1 shell true", "adb -s TESTSERIAL1 reconnect"}; strings.Join(f.calls, "|") != strings.Join(want, "|") {
		t.Errorf("calls %q", f.calls)
	}
}
