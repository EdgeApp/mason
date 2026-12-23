//go:build darwin && go1.25

package quicktime

// Learning, the USB gate and the memory against the fake helper, on
// synctest's clock.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// fakePhone is a phone on the rig's Mac.
type fakePhone struct {
	r        *rig
	udid     string
	capture  captureDevice
	deviceID int
	onUSB    bool
	listed   bool // its capture device is
}

// phonesOn puts phones on the rig's Mac, which can learn.
func (r *rig) phonesOn(phones ...*fakePhone) {
	r.canLearn = nil
	if r.names == nil {
		r.names = map[string]string{}
	}
	for i, p := range phones {
		p.r, p.deviceID, p.onUSB, p.listed = r, i+1, true, true
		r.names[p.udid] = p.capture.Name
	}
	r.phones = phones
	r.publish()
}

// set changes one phone and publishes that.
func (p *fakePhone) set(onUSB, listed bool) {
	p.r.mu.Lock()
	if onUSB && !p.onUSB {
		p.deviceID += 100
	}
	p.onUSB, p.listed = onUSB, listed
	p.r.mu.Unlock()
	p.r.publish()
}

// publish gives usbmux and the helper the phones as they are.
func (r *rig) publish() {
	r.mu.Lock()
	var list []captureDevice
	r.usb = map[string]int{}
	for _, p := range r.phones {
		if p.onUSB {
			r.usb[p.udid] = p.deviceID
		}
		if p.listed {
			list = append(list, p.capture)
		}
	}
	r.mu.Unlock()
	for _, f := range append([]*fakeHelper{r.f}, r.others...) {
		f.list(list...)
	}
}

// reenumerate is mason-usb-reenumerate: it returns before the phone leaves
// USB, which returns a second later. It is logged beside the control ops as
// "run <udid>".
func (r *rig) reenumerate(ctx context.Context, udid string) (usbreenum.Result, error) {
	r.f.mu.Lock()
	r.f.log = append(r.f.log, "run "+udid)
	r.f.mu.Unlock()
	i := slices.IndexFunc(r.phones, func(p *fakePhone) bool { return p.udid == udid })
	if i < 0 {
		return usbreenum.Result{}, errors.New("no such phone")
	}
	if r.program != nil {
		return usbreenum.Result{}, r.program(ctx, r.phones[i])
	}
	r.phones[i].leaves(300*time.Millisecond, time.Second)
	return usbreenum.Result{}, nil
}

// leaves takes the phone off USB after a while, and puts it back later.
func (p *fakePhone) leaves(after, away time.Duration) {
	time.AfterFunc(after, func() { p.set(false, false) })
	time.AfterFunc(after+away, func() { p.set(true, true) })
}

func phoneA(name string) *fakePhone {
	return &fakePhone{udid: udidA, capture: captureDevice{idA, name}}
}
func phoneB(name string) *fakePhone {
	return &fakePhone{udid: udidB, capture: captureDevice{idB, name}}
}

const idC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

func phoneC(name string) *fakePhone {
	return &fakePhone{udid: udidC, capture: captureDevice{idC, name}}
}

// slowly is a program that takes 2 s before the phone leaves, so that phones
// opened meanwhile queue behind the run.
func slowly(_ context.Context, p *fakePhone) error {
	time.Sleep(2 * time.Second)
	p.leaves(0, time.Second)
	return nil
}

// inRun waits until the re-enumeration of p has begun.
func (p *fakePhone) inRun() {
	p.r.t.Helper()
	for p.r.f.did("run "+p.udid) == 0 {
		if p.r.elapsed() > time.Minute {
			p.r.t.Fatalf("%s is not re-enumerated: %s", p.udid, p.r.f.history())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// open opens a rig phone under its lockdown name "iPhone".
func (p *fakePhone) open() *Device { return p.r.h.Open(p.r.phone(p.udid, "iPhone")) }

// learnedOwn checks that d captures from p's own capture device, matched by
// match.
func (p *fakePhone) learnedOwn(d *Device, match string) {
	p.r.t.Helper()
	res := d.Wait(context.Background())
	if res.Err != nil || res.Match != match || !res.Found {
		p.r.t.Fatalf("%s: %+v; want a match by %s\n%s", p.udid, res, match, p.r.f.history())
	}
	if p.r.f.did("open "+p.udid+" "+p.capture.ID) != 1 || p.r.f.did("open "+p.udid) != 1 {
		p.r.t.Fatalf("%s did not open %s: %s", p.udid, p.capture.ID, p.r.f.history())
	}
}

// queued is how many wait for the USB gate, and free whether nothing holds it
// or waits for it.
func (r *rig) queued() int {
	r.h.mu.Lock()
	defer r.h.mu.Unlock()
	return len(r.h.gate.queue)
}

func (r *rig) free() bool {
	r.h.mu.Lock()
	defer r.h.mu.Unlock()
	return r.h.gate.free()
}

// holdGate takes the USB gate alone, until release.
func (r *rig) holdGate() (release func()) {
	r.h.mu.Lock()
	defer r.h.mu.Unlock()
	t := r.h.gate.enter(gateLearn, nil)
	return func() {
		r.h.mu.Lock()
		defer r.h.mu.Unlock()
		r.h.gate.leave(t)
		r.h.notifyLocked()
	}
}

// failed waits for d to fail with reason and the texts.
func (r *rig) failed(d *Device, reason string, texts ...string) Result {
	r.t.Helper()
	res := d.Wait(context.Background())
	if capture.ReasonOf(res.Err, "") != reason {
		r.t.Fatalf("%+v; want %s", res, reason)
	}
	for _, text := range texts {
		if !strings.Contains(res.Err.Error(), text) {
			r.t.Errorf("no %q in: %v", text, res.Err)
		}
	}
	return res
}

// runsAlone checks that from each re-enumeration until its phone's open or
// close, the helper was told to open or stop nothing else, and no other
// re-enumeration ran.
func (r *rig) runsAlone() {
	r.t.Helper()
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	running := ""
	for _, l := range r.f.log {
		op, rest, _ := strings.Cut(l, " ")
		udid, _, _ := strings.Cut(rest, " ")
		switch {
		case op == "watch" || op == "unwatch":
		case running != "" && udid != running:
			r.t.Errorf("%s during the run of %s: %v", l, running, r.f.log)
			return
		case op == "run":
			running = udid
		default:
			running = ""
		}
	}
}

func TestLearn_SameName(t *testing.T) {
	inBubble(t, func(r *rig) {
		log := logTo(t)
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		da, db := a.open(), b.open()
		defer da.Close()
		defer db.Close()
		a.learnedOwn(da, matchLearned)
		b.learnedOwn(db, matchLearned)
		r.runsAlone()
		if r.f.did("run") != 2 {
			t.Errorf("runs: %s", r.f.history())
		}
		if got := readMemory(r.memory); got[udidA].Capture != idA || got[udidB].Capture != idB || got[udidA].LearnedAt.IsZero() {
			t.Errorf("memory %+v", got)
		}
		for _, text := range []string{
			"capture " + udidA + ": learned its capture device " + idA + ": its usbmux DeviceID went from 1 to 101, and the other USB iOS devices kept theirs (" + udidB,
			": waited ", "(match: learned)"} {
			if !strings.Contains(log(), text) {
				t.Errorf("no %q in the log:\n%s", text, log())
			}
		}
	})
}

// A renamed phone is learned: its old lockdown name, which another phone has
// now, contradicts nothing when devicectl does not answer.
func TestLearn_Renamed(t *testing.T) {
	for _, silent := range []bool{false, true} {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhoneRenamed"), phoneB("iPhone")
			r.phonesOn(a, b)
			if silent {
				r.namesErr, r.names = errors.New("no answer"), nil
			}
			d := a.open()
			defer d.Close()
			a.learnedOwn(d, matchLearned)
		})
	}
}

// Another phone's capture device is listed and quiet while this phone's
// appears at 5 s: it is waited for, then learned.
func TestLearn_AppearsAt5s(t *testing.T) {
	for _, onUSB := range []bool{true, false} {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhone"), phoneB("iPhone")
			r.phonesOn(a, b)
			a.set(true, false)
			r.at(time.Millisecond, func() { a.set(onUSB, false) })
			r.at(5*time.Second, func() { a.set(true, true) })
			d := a.open()
			defer d.Close()
			a.learnedOwn(d, matchLearned)
			if r.f.did("run") != 1 || r.elapsed() < 7*time.Second {
				t.Errorf("after %v: %s", r.elapsed(), r.f.history())
			}
		})
	}
}

// What must never re-enumerate.
func TestLearn_NeverRuns(t *testing.T) {
	t.Run("not on usbmux", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			r.phonesOn(phoneB("iPhone"), phoneC("Desk"), &fakePhone{udid: "other", capture: captureDevice{"id", "Other"}})
			r.refused(r.phone(udidA, "iPhone"), searchWait, capture.ReasonNoCaptureDevice, "usbmux lists it: no;", idB, idC)
			if r.f.did("run") != 0 {
				t.Error(r.f.history())
			}
		})
	})
	t.Run("leaves usbmux while it queues", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhone"), phoneB("iPhone")
			r.phonesOn(a, b)
			r.program = func(ctx context.Context, p *fakePhone) error {
				time.AfterFunc(10*time.Second, func() { b.set(false, false) })
				time.Sleep(9 * time.Second)
				p.leaves(0, 500*time.Millisecond)
				return nil
			}
			da := a.open()
			defer da.Close()
			a.inRun()
			db := b.open()
			defer db.Close()
			time.Sleep(5 * time.Second)
			if r.queued() != 1 {
				t.Fatal("B does not queue")
			}
			res := r.failed(db, capture.ReasonNoCaptureDevice, "usbmux lists it: no;", idA)
			if r.f.did("run "+udidB) != 0 || res.Found {
				t.Errorf("found %v: %s", res.Found, r.f.history())
			}
		})
	})
	t.Run("an empty list", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			a := phoneA("iPhone")
			r.phonesOn(a, phoneB("iPhone"))
			a.set(true, false)
			r.phones[1].set(true, false)
			r.refused(r.phone(udidA, "iPhone"), searchWait, capture.ReasonNoCaptureDevice, "none is listed")
			if r.f.did("run") != 0 {
				t.Error(r.f.history())
			}
		})
	})
	t.Run("the list empties while it queues", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhone"), phoneB("iPhone")
			r.phonesOn(a, b)
			release := r.holdGate()
			r.at(4*time.Second, func() { a.set(true, false); b.set(true, false) })
			r.at(10*time.Second, release)
			d := a.open()
			defer d.Close()
			res := r.failed(d, capture.ReasonNoCaptureDevice, "no capture device was listed at the end of a 10s wait, so it was not re-enumerated on USB", "usbmux lists it: yes")
			if got := r.elapsed(); r.f.did("run") != 0 || res.Found || got < 10*time.Second+stillWait || got > 11*time.Second+stillWait {
				t.Errorf("found %v after %v: %s", res.Found, got, r.f.history())
			}
			synctest.Wait()
			if !r.free() {
				t.Error("the gate is not free")
			}
			r.lockFree()
		})
	})
	t.Run("a list that never stops changing", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhone"), phoneB("iPhone")
			r.phonesOn(a, b)
			for i := range 40 {
				r.at(time.Duration(i+1)*500*time.Millisecond, func() { b.set(true, i%2 == 1) })
			}
			d := a.open()
			defer d.Close()
			res := r.failed(d, capture.ReasonNoCaptureDevice, "kept changing for 10s", "not re-enumerated")
			if got := r.elapsed(); r.f.did("run") != 0 || res.Found || got < searchWait+stillWait || got > searchWait+stillWait+time.Second {
				t.Errorf("found %v after %v: %s", res.Found, got, r.f.history())
			}
			synctest.Wait()
			if !r.free() {
				t.Error("the gate is not free")
			}
		})
	})
}

// A host or a program that never reached the phone leaves the name to decide.
func TestLearn_NotStarted(t *testing.T) {
	exit := fmt.Errorf("mason-usb-reenumerate: both the plain open and the seize failed (exit 6): %w", usbreenum.ErrNotStarted)
	for _, supported := range []bool{true, false} {
		for _, name := range []string{"Bench", "iPhone"} {
			inBubble(t, func(r *rig) {
				a := phoneA(name)
				r.phonesOn(a, phoneB("Desk"))
				r.program = func(context.Context, *fakePhone) error { return exit }
				why := "exit 6"
				if !supported {
					r.canLearn, why = usbreenum.ErrUnsupported, "needs mason-usb-reenumerate"
				}
				d := a.open()
				defer d.Close()
				if name == "Bench" {
					a.learnedOwn(d, matchName)
				} else if res := r.failed(d, capture.ReasonAmbiguousDeviceName, "cannot be learned: ", why); res.Found {
					t.Error("found")
				}
				if (r.f.did("run") == 1) != supported {
					t.Error(r.f.history())
				}
			})
		}
	}
}

// What may have re-enumerated the phone and proved nothing fails, also for a
// phone its name would match, and says so in Found and At.
func TestLearn_Unclear(t *testing.T) {
	for _, tc := range []struct {
		name    string
		program func(r *rig) func(context.Context, *fakePhone) error
		text    string
	}{
		{"timed out", func(*rig) func(context.Context, *fakePhone) error {
			return func(context.Context, *fakePhone) error {
				time.Sleep(10 * time.Second)
				return errors.New("no answer within 10s")
			}
		}, "failed: no answer within 10s"},
		{"another phone leaves too", func(r *rig) func(context.Context, *fakePhone) error {
			return func(_ context.Context, p *fakePhone) error {
				p.leaves(0, time.Second)
				r.phones[1].leaves(0, time.Second)
				return nil
			}
		}, "2 capture devices left"},
		{"the phone never leaves", func(*rig) func(context.Context, *fakePhone) error {
			return func(context.Context, *fakePhone) error { return nil }
		}, "usbmux did not list it again within 15s"},
		{"the list never settles", func(r *rig) func(context.Context, *fakePhone) error {
			return func(_ context.Context, p *fakePhone) error {
				p.leaves(0, time.Second)
				for i := range 20 {
					time.AfterFunc(time.Duration(i+2)*time.Second, func() { r.phones[1].set(true, i%2 == 1) })
				}
				return nil
			}
		}, "kept changing for 15s"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				a := phoneA("Bench")
				r.phonesOn(a, phoneB("Desk"))
				r.program = tc.program(r)
				d := a.open()
				defer d.Close()
				res := r.failed(d, capture.ReasonNoCaptureDevice, tc.text, "usbmux lists it: yes")
				if !res.Found || res.At.Sub(r.start) < quietWait || r.f.did(opOpen) != 0 || len(readMemory(r.memory)) != 0 {
					t.Errorf("%+v: %s", res, r.f.history())
				}
			})
		})
	}
}

// The program returns while usbmux still has the phone's old entry and the
// list is quiet; the phone leaves and returns afterwards.
func TestLearn_LeavesLate(t *testing.T) {
	inBubble(t, func(r *rig) {
		a := phoneA("iPhone")
		r.phonesOn(a, phoneB("iPhone"))
		r.program = func(_ context.Context, p *fakePhone) error {
			p.leaves(3*time.Second, time.Second)
			return nil
		}
		d := a.open()
		defer d.Close()
		a.learnedOwn(d, matchLearned)
	})
}

// The capture device returns later than usbmux has the phone back: the run
// follows on for it, within the same 15 s, and says so when it does not come.
func TestLearn_ReturnsLate(t *testing.T) {
	for _, returns := range []bool{true, false} {
		inBubble(t, func(r *rig) {
			a := phoneA("iPhone")
			r.phonesOn(a, phoneB("iPhone"))
			var ranAt time.Time
			r.program = func(_ context.Context, p *fakePhone) error {
				ranAt = time.Now()
				time.AfterFunc(500*time.Millisecond, func() { p.set(false, false) })
				time.AfterFunc(1500*time.Millisecond, func() { p.set(true, false) })
				if returns {
					time.AfterFunc(4500*time.Millisecond, func() { p.set(true, true) })
				}
				return nil
			}
			d := a.open()
			defer d.Close()
			if returns {
				a.learnedOwn(d, matchLearned)
				if got := time.Since(ranAt); got < 4500*time.Millisecond+quietWait || got > 5*time.Second+quietWait {
					t.Errorf("captured %v after the re-enumeration", got)
				}
				return
			}
			r.failed(d, capture.ReasonNoCaptureDevice, "capture device "+idA+" left with it and did not return")
			if got := time.Since(ranAt); got < followWait || got > followWait+time.Second || r.f.did(opOpen) != 0 {
				t.Errorf("failed %v after the re-enumeration: %s", got, r.f.history())
			}
		})
	}
}

// A capture list that is empty once the phone has its turn is waited for, and
// the phone is learned when its capture device is back.
func TestLearn_ListBackAfterTheQueue(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		release := r.holdGate()
		r.at(4*time.Second, func() { a.set(true, false); b.set(true, false) })
		r.at(10*time.Second, release)
		r.at(15*time.Second, func() { a.set(true, true); b.set(true, true) })
		d := a.open()
		defer d.Close()
		a.inRun()
		if got := r.elapsed(); got < 15*time.Second+quietWait {
			t.Errorf("re-enumerated after %v", got)
		}
		a.learnedOwn(d, matchLearned)
	})
}

// A device that was remembered for another phone proves the memory wrong:
// both entries go, and a phone waiting to open it does not.
func TestLearn_RememberedForAnother(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		if err := changeMemory(r.memory, func(m map[string]memoryEntry) { m[udidB] = memoryEntry{Capture: idA} }); err != nil {
			t.Fatal(err)
		}
		da := a.open()
		defer da.Close()
		time.Sleep(quietWait + time.Second) // A's run has begun
		db := b.open()
		defer db.Close()
		res := r.failed(da, capture.ReasonNoCaptureDevice, "was remembered as that of "+udidB)
		if !res.Found {
			t.Error("A was re-enumerated")
		}
		b.learnedOwn(db, matchLearned)
		if got := readMemory(r.memory); len(got) != 1 || got[udidB].Capture != idB {
			t.Errorf("memory %+v", got)
		}
	})
}

// An open closed, or whose caller's context ends, while it queues or is
// learned frees the gate at once.
func TestLearn_ClosedFreesTheGate(t *testing.T) {
	for _, tc := range []struct {
		name  string
		at    time.Duration // when A's caller goes
		found bool
		runs  int
	}{
		{"while it searches", quietWait - time.Second, false, 1},
		{"while the program runs", quietWait + 500*time.Millisecond, true, 2},
		{"while the phone is followed", quietWait + 3*time.Second, true, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				a, b := phoneA("iPhone"), phoneB("iPhone")
				r.phonesOn(a, b)
				r.program = func(ctx context.Context, p *fakePhone) error {
					p.leaves(300*time.Millisecond, time.Second)
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(time.Second):
						return nil
					}
				}
				ctx, cancel := context.WithCancel(context.Background())
				r.at(tc.at, cancel)
				da := a.open()
				if tc.found {
					a.inRun()
				}
				db := b.open()
				defer db.Close()
				res := da.Wait(ctx)
				if res.Err == nil || !strings.Contains(res.Err.Error(), "ended with its caller") || res.Found != tc.found || r.elapsed() != tc.at {
					t.Errorf("%+v after %v", res, r.elapsed())
				}
				if tc.found && res.At.Sub(r.start) < quietWait {
					t.Errorf("at %v", res.At.Sub(r.start))
				}
				b.learnedOwn(db, matchLearned)
				if r.f.did("run") != tc.runs || r.f.did("open "+udidA) != 0 {
					t.Error(r.f.history())
				}
			})
		})
	}
}

// The helper goes while the program runs: the capture fails with that, after
// the program has ended, and says that the phone may have left USB.
func TestLearn_HelperGoes(t *testing.T) {
	inBubble(t, func(r *rig) {
		a := phoneA("iPhone")
		r.phonesOn(a, phoneB("iPhone"))
		r.program = func(ctx context.Context, _ *fakePhone) error {
			r.f.kill()
			<-ctx.Done()
			time.Sleep(time.Second)
			return ctx.Err()
		}
		d := a.open()
		defer d.Close()
		if res := r.failed(d, capture.ReasonCaptureLost, "the capture helper exited"); !res.Found || r.elapsed() < quietWait+time.Second {
			t.Errorf("%+v after %v", res, r.elapsed())
		}
		synctest.Wait()
		if !r.free() {
			t.Error("the gate is not free")
		}
	})
}

// U6c: three phones open, and the second one's caller goes while it queues.
func TestLearn_CallerGoesWhileQueued(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b, c := phoneA("iPhone"), phoneB("iPhone"), phoneC("iPhone")
		r.phonesOn(a, b, c)
		r.program = slowly
		opened := []*Device{a.open()}
		a.inRun()
		for i, p := range []*fakePhone{b, c} {
			opened = append(opened, p.open())
			time.Sleep(700 * time.Millisecond)
			if n := r.queued(); n != i+1 {
				t.Fatalf("%d queued", n)
			}
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		at := r.elapsed()
		res := opened[1].Wait(ctx)
		if res.Err == nil || res.Found || r.elapsed() != at {
			t.Errorf("%+v after %v", res, r.elapsed()-at)
		}
		if r.f.did(opOpen) != 0 {
			t.Errorf("it waited for the first phone: %s", r.f.history())
		}
		a.learnedOwn(opened[0], matchLearned)
		c.learnedOwn(opened[2], matchLearned)
		if r.f.did("run "+udidB) != 0 {
			t.Error(r.f.history())
		}
		r.runsAlone()
		opened[0].Close()
		opened[2].Close()
	})
}

// A queue that passes its limit says so.
func TestQueue_Limit(t *testing.T) {
	inBubble(t, func(r *rig) {
		a := phoneA("iPhone")
		r.phonesOn(a, phoneB("iPhone"))
		release := r.holdGate()
		d := a.open()
		defer d.Close()
		res := r.failed(d, capture.ReasonHelperFailed, "waited 5m0s for other captures")
		if res.Found || r.elapsed() < queueWait || r.f.did("run") != 0 {
			t.Errorf("%+v after %v", res, r.elapsed())
		}
		if r.queued() != 0 {
			t.Error("still queued")
		}
		release()
	})
	// So does a new open whose phone's last session cannot stop.
	inBubble(t, func(r *rig) {
		a := phoneA("iPhone")
		r.phonesOn(a)
		d := a.open()
		mustCapture(t, d)
		release := r.holdGate()
		d.Close()
		e := a.open()
		defer e.Close()
		r.failed(e, capture.ReasonHelperFailed, "waited 5m0s for other captures")
		release()
	})
}

// The run is judged on a listing that answered after the quiet, not on an older
// one: while usbmux fails, another phone that left and returned would pass as
// one that stayed, and its capture device as this phone's.
func TestLearn_ListingsFailAfterTheReturn(t *testing.T) {
	for _, recovers := range []bool{false, true} {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhone"), phoneB("iPhone")
			r.phonesOn(a, b)
			fail := func(err error) func() {
				return func() { r.mu.Lock(); defer r.mu.Unlock(); r.usbErr = err }
			}
			r.program = func(context.Context, *fakePhone) error {
				// A's capture device is away too briefly for the helper to see.
				time.AfterFunc(300*time.Millisecond, func() { a.set(false, true) })
				time.AfterFunc(1300*time.Millisecond, func() { a.set(true, true) })
				time.AfterFunc(1900*time.Millisecond, fail(errors.New("connection refused")))
				b.leaves(2*time.Second, 500*time.Millisecond)
				if recovers {
					time.AfterFunc(8*time.Second, fail(nil))
				}
				return nil
			}
			d := a.open()
			defer d.Close()
			why := "usbmux gave no listing with it after the capture devices were quiet, within 15s"
			if recovers {
				why = "another USB iOS device left USB too: " + udidB
			}
			r.failed(d, capture.ReasonNoCaptureDevice, why)
			if got := readMemory(r.memory); len(got) != 0 || r.f.did(opOpen) != 0 {
				t.Errorf("memory %+v: %s", got, r.f.history())
			}
		})
	}
}

// Phones that never send a frame cost a healthy one behind them openHold each,
// not their whole opening, which goes on.
func TestGate_PhonesWithoutFrames(t *testing.T) {
	inBubble(t, func(r *rig) {
		var dark []*Device
		phones := []*fakePhone{phoneA("iPhone")}
		for i := range 4 {
			phones = append(phones, &fakePhone{udid: fmt.Sprintf("00008120-%016d", i), capture: captureDevice{fmt.Sprintf("id-%d", i), "iPhone"}})
		}
		r.phonesOn(phones...)
		if err := changeMemory(r.memory, func(m map[string]memoryEntry) {
			for _, p := range phones {
				m[p.udid] = memoryEntry{Capture: p.capture.ID}
			}
		}); err != nil {
			t.Fatal(err)
		}
		r.f.behaviour = func(udid string) deviceBehaviour {
			return deviceBehaviour{foundOnly: udid != udidA, startTakes: time.Second}
		}
		for _, p := range phones[1:] {
			dark = append(dark, p.open())
			time.Sleep(100 * time.Millisecond)
		}
		d := phones[0].open()
		defer d.Close()
		phones[0].learnedOwn(d, matchLearned)
		if got := r.elapsed(); got > 23*time.Second {
			t.Errorf("captured after %v, want about 21 s: 5 for each phone ahead and its own 1", got)
		}
		for _, d := range dark {
			r.failed(d, capture.ReasonHelperFailed, "did not start capturing within 15s")
		}
		if got, want := r.elapsed(), 3*openHold+openWait; got < want {
			t.Errorf("the last phone's opening ended after %v, want its whole %v", got, openWait)
		}
		r.lockFree()
	})
}

// A run that was queued behind an open counts its quiet from the end of that,
// though nothing left the capture list.
func TestLearn_QuietAfterAnOpen(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		if err := changeMemory(r.memory, func(m map[string]memoryEntry) { m[udidA] = memoryEntry{Capture: idA} }); err != nil {
			t.Fatal(err)
		}
		r.f.behaviour = func(udid string) deviceBehaviour { return deviceBehaviour{startTakes: time.Second} }
		db := b.open()
		defer db.Close()
		time.Sleep(1500 * time.Millisecond) // B, which is learned, asks for the gate at 2 s
		da := a.open()
		defer da.Close()
		mustCapture(t, da)
		capturedAt := time.Now()
		b.inRun()
		if got := time.Since(capturedAt); got < quietWait {
			t.Errorf("re-enumerated %v after the other's first frame", got)
		}
		b.learnedOwn(db, matchLearned)
	})
}

// A remembered phone that the open ahead of it drops off USB is waited for once
// it has its turn, and opens the capture device it was matched with, not another
// one of its name. One that does not return says so.
func TestOpen_LeavesWhileQueued(t *testing.T) {
	for _, returns := range []bool{true, false} {
		t.Run(fmt.Sprintf("it returns %v", returns), func(t *testing.T) {
			inBubble(t, func(r *rig) {
				a, b, c := phoneA("iPhone"), phoneB("iPhone"), phoneC("iPhone")
				r.phonesOn(a, b, c)
				c.set(false, false)
				if err := changeMemory(r.memory, func(m map[string]memoryEntry) {
					m[udidA], m[udidB] = memoryEntry{Capture: idA}, memoryEntry{Capture: idB}
				}); err != nil {
					t.Fatal(err)
				}
				r.f.behaviour = func(string) deviceBehaviour { return deviceBehaviour{startTakes: time.Second} }
				da := a.open()
				defer da.Close()
				r.at(500*time.Millisecond, func() { b.set(false, false); c.set(true, true) })
				if returns {
					r.at(2200*time.Millisecond, func() { b.set(true, true) })
				}
				time.Sleep(100 * time.Millisecond)
				db := b.open()
				defer db.Close()
				a.learnedOwn(da, matchLearned)
				turnAt := r.elapsed() + lockTurn
				if returns {
					b.learnedOwn(db, matchLearned)
					if got := r.elapsed(); got < 3200*time.Millisecond || got > 3300*time.Millisecond {
						t.Errorf("captured after %v, want 1 s after its return", got)
					}
					return
				}
				r.failed(db, capture.ReasonNoCaptureDevice, "it was matched with \"iPhone\" "+idB+", which then left and did not return within 5s",
					"usbmux lists it: no", "\"iPhone\" "+idB+" (gone)")
				if got := r.elapsed() - turnAt; got < returnWait || got > returnWait+100*time.Millisecond || r.f.did("open "+udidB) != 0 {
					t.Errorf("failed %v after its turn: %s", got, r.f.history())
				}
				synctest.Wait()
				if !r.free() {
					t.Error("the gate is not free")
				}
				r.lockFree()
			})
		})
	}
}

// A wait for the capture device's return ends with the open's caller, and with
// the helper.
func TestOpen_ReturnWaitEnds(t *testing.T) {
	for _, gone := range []bool{false, true} {
		inBubble(t, func(r *rig) {
			a := phoneA("iPhone")
			r.phonesOn(a)
			if err := changeMemory(r.memory, func(m map[string]memoryEntry) { m[udidA] = memoryEntry{Capture: idA} }); err != nil {
				t.Fatal(err)
			}
			release := r.holdGate()
			r.at(time.Second, func() { a.set(false, false) })
			r.at(2*time.Second, release)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			want := "ended with its caller"
			if gone {
				want = "the capture helper exited"
				cancel = r.f.kill
			}
			r.at(4*time.Second, cancel)
			d := a.open()
			defer d.Close()
			if res := d.Wait(ctx); res.Err == nil || !strings.Contains(res.Err.Error(), want) || r.elapsed() != 4*time.Second {
				t.Errorf("%+v after %v", res, r.elapsed())
			}
			synctest.Wait()
			if !r.free() || r.f.did(opOpen) != 0 {
				t.Errorf("free %v: %s", r.free(), r.f.history())
			}
			r.lockFree()
		})
	}
}

// The hub's USB recovery has USB to itself: it waits for the run in progress,
// and captures wait for it. It waits a minute at the most.
func TestAlone(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		r.program = slowly
		da := a.open()
		defer da.Close()
		a.inRun()
		release := r.h.alone(context.Background(), udidC)
		if r.f.did("open "+udidA+" "+idA) != 1 {
			t.Errorf("it did not wait for the run: %s", r.f.history())
		}
		if unlock, _, err := lockUSB(r.lock); !errors.Is(err, fsage.ErrLocked) {
			if unlock != nil {
				unlock()
			}
			t.Errorf("other processes are not kept off: %v", err)
		}
		db := b.open()
		defer db.Close()
		time.Sleep(20 * time.Second)
		if r.f.did("run "+udidB) != 0 {
			t.Errorf("a run during the recovery: %s", r.f.history())
		}
		release()
		release() // once is enough
		b.learnedOwn(db, matchLearned)
		mustCapture(t, da)
	})
	inBubble(t, func(r *rig) {
		log := logTo(t)
		hold := r.holdGate()
		release := r.h.alone(context.Background(), udidC)
		if r.elapsed() != aloneWait || r.queued() != 0 || !strings.Contains(log(), "has no turn on USB and goes on without") {
			t.Errorf("after %v, %d queued:\n%s", r.elapsed(), r.queued(), log())
		}
		release()
		hold()
		if !r.free() {
			t.Error("the gate is not free")
		}
	})
	// Another process keeps the lock: this one's captures still wait for the
	// recovery.
	inBubble(t, func(r *rig) {
		log := logTo(t)
		b := phoneB("iPhone")
		r.phonesOn(b)
		if err := changeMemory(r.memory, func(m map[string]memoryEntry) { m[udidB] = memoryEntry{Capture: idB} }); err != nil {
			t.Fatal(err)
		}
		unlock := r.takeLock()
		release := r.h.alone(context.Background(), udidC)
		if r.elapsed() != aloneWait || !strings.Contains(log(), "goes on without the USB lock") || strings.Contains(log(), "has no turn on USB") {
			t.Errorf("after %v:\n%s", r.elapsed(), log())
		}
		unlock()
		db := b.open()
		defer db.Close()
		time.Sleep(10 * time.Second)
		if r.f.did(opOpen) != 0 {
			t.Errorf("an open during the recovery: %s", r.f.history())
		}
		release()
		b.learnedOwn(db, matchLearned)
	})
	// A caller that ends does not go on, so nothing says that it does.
	for _, locked := range []bool{false, true} {
		inBubble(t, func(r *rig) {
			log := logTo(t)
			take := r.holdGate
			if locked {
				take = r.takeLock
			}
			hold := take()
			ctx, cancel := context.WithCancel(context.Background())
			r.at(5*time.Second, cancel)
			release := r.h.alone(ctx, udidC)
			if r.elapsed() != 5*time.Second || strings.Contains(log(), "goes on without") {
				t.Errorf("after %v:\n%s", r.elapsed(), log())
			}
			release()
			hold()
			if !r.free() {
				t.Error("the gate is not free")
			}
			r.lockFree()
		})
	}
}

// A phone that fails its opening keeps the gate until its session is stopped,
// and the next run re-enumerates 2 s after that; 5 s is the most it waits for
// the helper to say so.
func TestGate_FailedOpening(t *testing.T) {
	for _, noClosed := range []bool{false, true} {
		inBubble(t, func(r *rig) {
			a, b := phoneA("iPhone"), phoneB("iPhone")
			r.phonesOn(a, b)
			r.f.noClosed = noClosed
			r.f.behaviour = func(udid string) deviceBehaviour {
				if udid == udidA {
					return deviceBehaviour{unavailable: capture.ReasonHelperFailed}
				}
				return deviceBehaviour{}
			}
			var ranAt time.Time
			r.program = func(_ context.Context, p *fakePhone) error {
				if p == b {
					ranAt = time.Now()
				}
				p.leaves(0, time.Second)
				return nil
			}
			da := a.open()
			a.inRun()
			db := b.open()
			waitState(t, da.Session(), capture.StateUnavailable)
			failedAt := time.Now()
			r.failed(da, capture.ReasonHelperFailed, "fake helper-failed")
			b.learnedOwn(db, matchLearned)
			want := quietWait
			if noClosed {
				want += closedWait
			}
			if got := ranAt.Sub(failedAt); got < want || got > want+usbPoll {
				t.Errorf("no closed %v: the next run began %v after the failure, want %v", noClosed, got, want)
			}
			r.runsAlone()
			da.Close()
			db.Close()
		})
	}
}

// A phone without a frame gives the gate up before it fails, so its stop can
// wait for a run. Its attach goes on, and connects to the phone, only once the
// helper said that the session stopped, unless it is cancelled or the queue's
// limit passes.
func TestWait_FailedOpeningStops(t *testing.T) {
	const failsAt, releasedAt, closedAt = 15 * time.Second, 30 * time.Second, 32 * time.Second
	for _, tc := range []struct {
		name     string
		cancelAt time.Duration // 0 for never
		stuck    bool          // the run never ends
		want     time.Duration // when Wait answers
	}{
		{"stopped", 0, false, closedAt},
		{"cancelled", 20 * time.Second, false, 20 * time.Second},
		{"limit", 0, true, failsAt + queueWait},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				a := phoneA("iPhone")
				r.phonesOn(a)
				if err := changeMemory(r.memory, func(m map[string]memoryEntry) { m[udidA] = memoryEntry{Capture: idA} }); err != nil {
					t.Fatal(err)
				}
				r.f.behaviour = func(string) deviceBehaviour { return deviceBehaviour{foundOnly: true} }
				r.f.noClosed = true
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				if tc.cancelAt != 0 {
					r.at(tc.cancelAt, cancel)
				}
				d := a.open()
				defer d.Close()
				r.at(10*time.Second, func() {
					release := r.holdGate()
					if !tc.stuck {
						r.at(releasedAt, release)
						r.at(closedAt, func() { r.f.closed(udidA) })
					}
				})
				res := d.Wait(ctx)
				got := r.elapsed()
				if capture.ReasonOf(res.Err, "") != capture.ReasonHelperFailed || !strings.Contains(res.Err.Error(), "did not start capturing within 15s") || !res.Found {
					t.Errorf("%+v", res)
				}
				if got < tc.want-time.Second || got > tc.want+time.Second {
					t.Errorf("answered after %v, want %v: %s", got, tc.want, r.f.history())
				}
				if at := res.At.Sub(r.start); tc.want == closedAt && at != closedAt {
					t.Errorf("At is %v, want the stop's %v", at, closedAt)
				}
			})
		})
	}
}

// A stop asked for during another phone's run goes out after it, while Close
// returns at once; a new open of the stopping phone follows the stop.
func TestGate_StopDuringARun(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		da := a.open()
		a.learnedOwn(da, matchLearned)
		db := b.open()
		defer db.Close()
		b.inRun()
		began := time.Now()
		da.Close()
		if time.Since(began) != 0 {
			t.Errorf("Close took %v", time.Since(began))
		}
		again := a.open()
		defer again.Close()
		time.Sleep(time.Second)
		if r.f.did(opClose) != 0 {
			t.Errorf("stopped during the run: %s", r.f.history())
		}
		b.learnedOwn(db, matchLearned)
		mustCapture(t, again)
		r.runsAlone()
		h := r.f.history()
		if at := []int{strings.Index(h, "open "+udidB), strings.Index(h, "close "+udidA), strings.LastIndex(h, "open "+udidA)}; !slices.IsSorted(at) || at[1] < 0 || r.f.did("run "+udidA) != 1 {
			t.Errorf("order %v: %s", at, h)
		}
	})
}

// U6b: eight phones opened together, with an empty memory and then a full
// one. A phone whose open overlapped another's would not capture, as on a Mac.
func TestLearn_EightTogether(t *testing.T) {
	inBubble(t, func(r *rig) {
		var phones []*fakePhone
		for i := range 8 {
			phones = append(phones, &fakePhone{udid: fmt.Sprintf("00008120-%016d", i), capture: captureDevice{fmt.Sprintf("id-%d", i), "iPhone"}})
		}
		r.phonesOn(phones...)
		r.f.behaviour = func(string) deviceBehaviour { return deviceBehaviour{startTakes: time.Second} }
		for _, runs := range []int{8, 0} {
			r.f.mu.Lock()
			r.f.log = nil
			r.f.mu.Unlock()
			began := time.Now()
			var opened []*Device
			for _, p := range phones {
				opened = append(opened, p.open())
			}
			for i, p := range phones {
				p.learnedOwn(opened[i], matchLearned)
			}
			r.runsAlone()
			took := time.Since(began)
			if r.f.did("run") != runs || (runs == 0 && took > 10*time.Second) || took > time.Minute {
				t.Errorf("%d runs in %v, want %d", r.f.did("run"), took, runs)
			}
			for _, p := range phones {
				if n := r.f.did("run " + p.udid); n > 1 {
					t.Errorf("%s was re-enumerated %d times", p.udid, n)
				}
			}
			for _, d := range opened {
				d.Close()
			}
			time.Sleep(time.Second)
		}
	})
}

// A phone that turns out to be alone by the time it has the gate is matched by
// its name, and not re-enumerated.
func TestLearn_AloneByThen(t *testing.T) {
	inBubble(t, func(r *rig) {
		a, b := phoneA("iPhone"), phoneB("iPhone")
		r.phonesOn(a, b)
		b.set(false, true)
		release := r.holdGate()
		r.at(5*time.Second, func() { b.set(false, false) })
		r.at(8*time.Second, release)
		d := a.open()
		defer d.Close()
		a.learnedOwn(d, matchName)
		if r.f.did("run") != 0 || r.elapsed() < 8*time.Second {
			t.Errorf("after %v: %s", r.elapsed(), r.f.history())
		}
	})
}

// U7: a remembered phone is not re-enumerated, whenever its capture device
// appears.
func TestMemory_NotLearnedAgain(t *testing.T) {
	remember := func(t *testing.T, r *rig, udid, id string) {
		t.Helper()
		if err := changeMemory(r.memory, func(m map[string]memoryEntry) { m[udid] = memoryEntry{Capture: id} }); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name string
		at   time.Duration // when A's device appears
		busy bool          // another run holds the gate until 11 s
	}{
		{"at once", 0, false},
		{"at 9 s", 9 * time.Second, false},
		{"while it queues", searchWait + 500*time.Millisecond, true},
		{"just before the re-enumeration", searchWait + time.Second, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				a, c := phoneA("iPhone"), phoneC("iPhone")
				r.phonesOn(a, phoneB("iPhone"), c)
				remember(t, r, udidA, idA)
				if tc.at > 0 {
					a.set(true, false)
					r.at(tc.at, func() { a.set(true, true) })
				}
				if tc.name == "just before the re-enumeration" {
					// The list stays unquiet, so A holds the gate and waits.
					r.at(searchWait-500*time.Millisecond, func() { c.set(true, false) })
				}
				if tc.busy {
					r.at(searchWait+time.Second, r.holdGate())
				}
				d := a.open()
				defer d.Close()
				a.learnedOwn(d, matchLearned)
				if r.f.did("run") != 0 || r.elapsed() < tc.at || r.elapsed() > tc.at+time.Second {
					t.Errorf("after %v: %s", r.elapsed(), r.f.history())
				}
				if tc.at == 0 && r.lookups > 0 {
					t.Errorf("%d name lookups", r.lookups)
				}
			})
		})
	}
	t.Run("replaced", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			a := phoneA("iPhone")
			r.phonesOn(a, phoneB("iPhone"))
			remember(t, r, udidA, idC)
			d := a.open()
			defer d.Close()
			a.learnedOwn(d, matchLearned)
			if got := readMemory(r.memory)[udidA].Capture; got != idA || r.f.did("run") != 1 || r.elapsed() < searchWait {
				t.Errorf("memory %s after %v: %s", got, r.elapsed(), r.f.history())
			}
		})
	})
	t.Run("named in the failure", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			r.phonesOn(phoneB("iPhone"))
			remember(t, r, udidA, idA)
			r.refused(r.phone(udidA, "iPhone"), searchWait, capture.ReasonNoCaptureDevice, "looked for "+idA+" (learned), then by name")
		})
	})
	t.Run("cannot be written", func(t *testing.T) {
		inBubble(t, func(r *rig) {
			log := logTo(t)
			a := phoneA("iPhone")
			r.phonesOn(a, phoneB("iPhone"))
			file := r.memory + "-file"
			if err := errors.Join(os.MkdirAll(file[:strings.LastIndex(file, "/")], 0o755), os.WriteFile(file, nil, 0o600)); err != nil {
				t.Fatal(err)
			}
			r.memory = file + "/" + memoryFile
			d := a.open()
			defer d.Close()
			a.learnedOwn(d, matchLearned)
			if !strings.Contains(log(), "its capture device is not remembered") {
				t.Errorf("log:\n%s", log())
			}
		})
	})
}
