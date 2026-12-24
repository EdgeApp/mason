//go:build darwin && go1.25

package quicktime

// The USB lock between engine processes: Hosts that share the lock's file, as
// two processes do, each through an open file of its own.

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

// process is another engine process on the rig's Mac: a Host with a helper
// and a memory of its own. As on a real Mac, a phone leaves USB and returns
// when its capture device is opened, by either process.
func (r *rig) process() (*Host, *fakeHelper) {
	f, dir := newFakeHelper(r.t), filepath.Dir(r.lock)
	for _, helper := range []*fakeHelper{r.f, f} {
		helper.behaviour = func(udid string) deviceBehaviour {
			for _, p := range r.phones {
				if p.udid == udid {
					p.leaves(0, 300*time.Millisecond)
				}
			}
			return deviceBehaviour{startTakes: time.Second}
		}
	}
	cfg := r.h.cfg
	cfg.launch = f.launch
	cfg.memory = func() string { return filepath.Join(dir, "other", memoryFile) }
	h := newHost(cfg)
	h.ln, h.dir = noListener{}, filepath.Dir(dir)
	f.dial = func(string) (net.Conn, error) {
		mine, host := memConns()
		go h.handshake(host)
		return mine, nil
	}
	r.others = append(r.others, f)
	r.publish()
	return h, f
}

// takeLock has another process hold the USB lock, until release.
func (r *rig) takeLock() (release func()) {
	r.t.Helper()
	unlock, _, err := lockUSB(r.lock)
	if err != nil {
		r.t.Fatal(err)
	}
	return unlock
}

// lockFree checks that nobody holds the USB lock.
func (r *rig) lockFree() {
	r.t.Helper()
	unlock, _, err := lockUSB(r.lock)
	if err != nil {
		r.t.Fatalf("the USB lock: %v", err)
	}
	unlock()
}

// One process learns A while another opens B, remembered or to be learned
// too, at any moment of that: both capture.
func TestUSBLock_TwoProcesses(t *testing.T) {
	for _, known := range []bool{true, false} {
		for _, after := range []time.Duration{0, 1500 * time.Millisecond, 3 * time.Second, 4500 * time.Millisecond, 6 * time.Second} {
			t.Run(fmt.Sprintf("B remembered %v, %v later", known, after), func(t *testing.T) {
				inBubble(t, func(r *rig) {
					a, b, c := phoneA("Phone A"), phoneB("Phone B"), phoneC("Phone C")
					r.phonesOn(a, b, c)
					h, f := r.process()
					defer func() { f.kill() }()
					if known {
						if err := changeMemory(h.cfg.memory(), func(m map[string]memoryEntry) { m[udidB] = memoryEntry{Capture: idB} }); err != nil {
							t.Fatal(err)
						}
					}
					da := a.open()
					defer da.Close()
					time.Sleep(after)
					db := h.Open(r.phone(udidB, "Phone B"))
					defer db.Close()
					if res := da.Wait(context.Background()); res.Err != nil || res.Match != matchLearned {
						t.Errorf("A: %+v", res)
					}
					if res := db.Wait(context.Background()); res.Err != nil || res.Match != matchLearned {
						t.Errorf("B: %+v", res)
					}
					if f.did("open "+udidB+" "+idB) != 1 || r.f.did("open "+udidA+" "+idA) != 1 {
						t.Errorf("opened %s; %s", r.f.history(), f.history())
					}
					r.lockFree()
				})
			})
		}
	}
}

// A run counts its quiet from when another process last gave the lock up, also
// when it gets the lock at its first try. A time in the future, after a change
// of the clock, counts as now, and a lock never used costs nothing.
func TestUSBLock_QuietAfterAnotherProcess(t *testing.T) {
	inBubble(t, func(r *rig) {
		log := logTo(t)
		a, b := phoneA("Phone A"), phoneB("Phone B")
		r.phonesOn(a, b)
		h, f := r.process()
		defer f.kill()
		f.behaviour = func(string) deviceBehaviour { return deviceBehaviour{startTakes: time.Second} }
		if err := changeMemory(h.cfg.memory(), func(m map[string]memoryEntry) { m[udidB] = memoryEntry{Capture: idB} }); err != nil {
			t.Fatal(err)
		}
		da := a.open()
		defer da.Close()
		time.Sleep(900 * time.Millisecond) // A asks for the lock at 2 s
		db := h.Open(r.phone(udidB, "Phone B"))
		defer db.Close()
		mustCapture(t, db)
		gaveUp := time.Now()
		a.inRun()
		if got := time.Since(gaveUp); got < quietWait || got > quietWait+usbPoll {
			t.Errorf("re-enumerated %v after the other process's first frame", got)
		}
		if strings.Contains(log(), "waiting for it") {
			t.Error("the lock was not free at the first try")
		}
		a.learnedOwn(da, matchLearned)
	})
	for _, tc := range []struct {
		name   string
		usedAt time.Duration // from A's open; 0 for no file
		runAt  time.Duration
	}{
		{"never used", 0, quietWait},
		{"used long ago", -time.Hour, quietWait},
		{"used in the future", time.Hour, 2 * quietWait},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				a := phoneA("Phone A")
				r.phonesOn(a, phoneB("Phone B"))
				if tc.usedAt != 0 {
					r.takeLock()()
					at := r.start.Add(tc.usedAt)
					if err := os.Chtimes(r.lock, at, at); err != nil {
						t.Fatal(err)
					}
				}
				d := a.open()
				defer d.Close()
				a.inRun()
				if got := r.elapsed(); got < tc.runAt || got > tc.runAt+usbPoll {
					t.Errorf("re-enumerated after %v, want %v", got, tc.runAt)
				}
				a.learnedOwn(d, matchLearned)
			})
		})
	}
}

// A phone that fails its opening keeps the lock until its session is stopped.
func TestUSBLock_KeptUntilStopped(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.phonesOn(phoneA("Phone A"))
		r.f.behaviour = func(string) deviceBehaviour { return deviceBehaviour{unavailable: capture.ReasonHelperFailed} }
		r.f.noClosed = true
		d := r.phones[0].open()
		defer d.Close()
		waitState(t, d.Session(), capture.StateUnavailable)
		if unlock, _, err := lockUSB(r.lock); !errors.Is(err, fsage.ErrLocked) {
			if unlock != nil {
				unlock()
			}
			t.Errorf("before the stop: %v", err)
		}
		r.failed(d, capture.ReasonHelperFailed, "fake helper-failed") // answers after the stop
		synctest.Wait()
		r.lockFree()
	})
}

// Processes take turns: one with captures queued gives the lock to another that
// waits, before its queue is empty.
func TestUSBLock_TakesTurns(t *testing.T) {
	inBubble(t, func(r *rig) {
		var phones []*fakePhone
		for i := range 5 {
			phones = append(phones, &fakePhone{udid: fmt.Sprintf("00008120-%016d", i), capture: captureDevice{fmt.Sprintf("id-%d", i), "iPhone"}})
		}
		b := phoneB("Phone B")
		r.phonesOn(append(phones, b)...)
		h, f := r.process()
		defer func() { f.kill() }()
		for _, helper := range []*fakeHelper{r.f, f} {
			helper.behaviour = func(string) deviceBehaviour { return deviceBehaviour{startTakes: 1030 * time.Millisecond} }
		}
		for _, host := range []*Host{r.h, h} {
			if err := changeMemory(host.cfg.memory(), func(m map[string]memoryEntry) {
				for _, p := range r.phones {
					m[p.udid] = memoryEntry{Capture: p.capture.ID}
				}
			}); err != nil {
				t.Fatal(err)
			}
		}
		for _, p := range phones {
			defer p.open().Close()
		}
		time.Sleep(500 * time.Millisecond)
		db := h.Open(r.phone(udidB, "Phone B"))
		defer db.Close()
		mustCapture(t, db)
		if n := r.f.did(opOpen); n > 2 {
			t.Errorf("the other process waited for %d opens of this one", n)
		}
		time.Sleep(10 * time.Second)
	})
}

// A wait for another process ends with the open's caller, and with queueWait,
// and leaves neither the gate nor the lock held.
func TestUSBLock_WaitEnds(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("Phone A"), phoneB("Phone B")
		r.phonesOn(a, b)
		release := r.takeLock()
		ctx, cancel := context.WithCancel(context.Background())
		r.at(20*time.Second, cancel)
		d := a.open()
		if res := d.Wait(ctx); res.Err == nil || res.Found || r.elapsed() != 20*time.Second ||
			!strings.Contains(res.Err.Error(), "ended with its caller") {
			t.Errorf("cancelled: %+v after %v", res, r.elapsed())
		}
		synctest.Wait()
		if !r.free() {
			t.Error("the gate is not free")
		}
		began := r.elapsed()
		d = b.open()
		defer d.Close()
		r.failed(d, capture.ReasonHelperFailed, "waited 5m0s for other captures on this Mac")
		if took := r.elapsed() - began; took < queueWait || took > queueWait+searchWait {
			t.Errorf("gave up after %v", took)
		}
		synctest.Wait()
		if !r.free() || r.f.did("run")+r.f.did("open") != 0 {
			t.Errorf("free %v: %s", r.free(), r.f.history())
		}
		release()
		r.lockFree()
	})
}

// The helper goes while its phone waits: the wait ends at once.
func TestUSBLock_HelperGoesWhileWaiting(t *testing.T) {
	inBubble(t, func(r *rig) {
		a := phoneA("Phone A")
		r.phonesOn(a, phoneB("Phone B"))
		release := r.takeLock()
		r.at(10*time.Second, r.f.kill)
		d := a.open()
		defer d.Close()
		r.failed(d, capture.ReasonCaptureLost, "the capture helper exited")
		if r.elapsed() != 10*time.Second {
			t.Errorf("after %v", r.elapsed())
		}
		synctest.Wait()
		release()
		if !r.free() {
			t.Error("the gate is not free")
		}
		r.lockFree()
	})
}

// A lock that cannot be made costs no capture.
func TestUSBLock_Unusable(t *testing.T) {
	inBubble(t, func(r *rig) {
		log := logTo(t)
		file := filepath.Join(filepath.Dir(filepath.Dir(r.lock)), "file")
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		r.lock = filepath.Join(file, usbLockFile)
		a, b := phoneA("Phone A"), phoneB("Phone B")
		r.phonesOn(a, b)
		da, db := a.open(), b.open()
		defer da.Close()
		defer db.Close()
		a.learnedOwn(da, matchLearned)
		b.learnedOwn(db, matchLearned)
		if !strings.Contains(log(), "the USB lock cannot be used") {
			t.Errorf("not logged:\n%s", log())
		}
	})
}

func TestLockUSB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cap", usbLockFile)
	unlock, _, err := lockUSB(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := lockUSB(path); !errors.Is(err, fsage.ErrLocked) {
		t.Errorf("a second holder: %v", err)
	}
	unlock()
	if unlock, _, err = lockUSB(path); err != nil {
		t.Fatal(err)
	}
	unlock()
	if fi, err := os.Stat(filepath.Dir(path)); err != nil || fi.Mode().Perm() != 0o700 {
		t.Errorf("directory: %v %v", fi, err)
	}
	// Someone else's directory, and a link in its place, are not trusted.
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(filepath.Dir(path), link); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"/usr", link} {
		if _, _, err := lockUSB(filepath.Join(dir, usbLockFile)); err == nil || !strings.Contains(err.Error(), "not a directory of this user") {
			t.Errorf("%s: %v", dir, err)
		}
	}
	// A lock file that cannot be opened.
	if err := os.Mkdir(filepath.Join(filepath.Dir(path), "dir"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := lockUSB(filepath.Join(filepath.Dir(path), "dir")); err == nil || errors.Is(err, fsage.ErrLocked) {
		t.Errorf("a directory as the lock: %v", err)
	}
}

// macOS deletes files in /tmp that were not used for three days: taking the
// lock renews the file's times, and a lock on a deleted file is none.
func TestLockUSB_FileDeleted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cap", usbLockFile)
	take := func() func() {
		t.Helper()
		unlock, _, err := lockUSB(path)
		if err != nil {
			t.Fatal(err)
		}
		return unlock
	}
	take()()
	old := time.Now().Add(-96 * time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	take()()
	if fi, err := os.Stat(path); err != nil || time.Since(fi.ModTime()) > time.Hour {
		t.Errorf("the times were not renewed: %v %v", fi, err)
	}

	real := tryLockFile
	t.Cleanup(func() { tryLockFile = real })
	for _, replaced := range []bool{false, true} {
		tryLockFile = func(p string) (*os.File, error) {
			f, err := real(p)
			if err := errors.Join(err, os.Remove(p)); err != nil {
				t.Fatal(err)
			}
			if replaced {
				if err := os.WriteFile(p, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			return f, err
		}
		if _, _, err := lockUSB(path); !errors.Is(err, fsage.ErrLocked) {
			t.Errorf("replaced %v: a lock on a deleted file: %v", replaced, err)
		}
		tryLockFile = real
		take()()
	}
}

// Every process of a user has the same path, whatever its environment.
func TestUSBLockPath(t *testing.T) {
	for _, k := range []string{"TMPDIR", "HOME", "MAESTRO_RUNNER_HOME"} {
		t.Setenv(k, t.TempDir())
	}
	if got := usbLockPath(501); got != "/tmp/maestro-d-cap-501/usb.lock" {
		t.Error(got)
	}
}

// Another process has the lock and is killed: the phone that waits for it
// then captures.
func TestUSBLock_HolderDies(t *testing.T) {
	const holder = "QUICKTIME_TEST_USB_LOCK"
	if path := os.Getenv(holder); path != "" {
		if _, _, err := lockUSB(path); err != nil {
			t.Fatal(err)
		}
		fmt.Println("locked")
		_, _ = io.Copy(io.Discard, os.Stdin)
		return
	}
	log := logTo(t)
	path := filepath.Join(t.TempDir(), "cap", usbLockFile)
	cmd := exec.Command(os.Args[0], "-test.run=^TestUSBLock_HolderDies$")
	cmd.Env = append(os.Environ(), holder+"="+path)
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	if line, err := bufio.NewReader(out).ReadString('\n'); err != nil || line != "locked\n" {
		t.Fatalf("the holder: %q %v", line, err)
	}

	h := testHost(t, newFakeHelper(t))
	h.cfg.lockUSB = func() (func(), time.Time, error) { return lockUSB(path) }
	d := h.Open(Phone{UDID: "A", LockdownName: "Phone A"})
	defer d.Close()
	for deadline := time.Now().Add(10 * time.Second); !strings.Contains(log(), "waiting for it"); {
		if time.Now().After(deadline) {
			t.Fatalf("it does not wait:\n%s", log())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if res := d.Wait(ctx); res.Err != nil {
		t.Fatalf("%+v\n%s", res, log())
	}
}
