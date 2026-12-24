//go:build darwin && go1.25

package quicktime

// The capture start's phases against the fake helper, on synctest's clock:
// the limits are the real ones and the tests take no time.

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// memPipe is one direction of an in-memory connection. Unlike net.Pipe it
// buffers, as a unix socket does.
type memPipe struct {
	mu     sync.Mutex
	more   *sync.Cond
	buf    []byte
	closed bool
}

func newMemPipe() *memPipe {
	p := &memPipe{}
	p.more = sync.NewCond(&p.mu)
	return p
}

func (p *memPipe) close() {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	p.more.Broadcast()
}

// memConn is one end of an in-memory connection.
type memConn struct{ in, out *memPipe }

func memConns() (net.Conn, net.Conn) {
	a, b := newMemPipe(), newMemPipe()
	return &memConn{a, b}, &memConn{b, a}
}

func (c *memConn) Read(b []byte) (int, error) {
	c.in.mu.Lock()
	defer c.in.mu.Unlock()
	for len(c.in.buf) == 0 {
		if c.in.closed {
			return 0, io.EOF
		}
		c.in.more.Wait()
	}
	n := copy(b, c.in.buf)
	c.in.buf = c.in.buf[n:]
	return n, nil
}

func (c *memConn) Write(b []byte) (int, error) {
	c.out.mu.Lock()
	defer c.out.mu.Unlock()
	if c.out.closed {
		return 0, io.ErrClosedPipe
	}
	c.out.buf = append(c.out.buf, b...)
	c.out.more.Broadcast()
	return len(b), nil
}

func (c *memConn) Close() error                     { c.in.close(); c.out.close(); return nil }
func (*memConn) LocalAddr() net.Addr                { return nil }
func (*memConn) RemoteAddr() net.Addr               { return nil }
func (*memConn) SetDeadline(time.Time) error        { return nil }
func (*memConn) SetReadDeadline(time.Time) error    { return nil }
func (*memConn) SetWriteDeadline(t time.Time) error { return nil }

// noListener stands for the Host's socket, which the bubble does not use.
type noListener struct{ net.Listener }

func (noListener) Close() error { return nil }

// rig is a Host in a synctest bubble: the fake helper, usbmux's USB devices
// and devicectl's names.
type rig struct {
	t     *testing.T
	h     *Host
	f     *fakeHelper
	start time.Time

	mu       sync.Mutex
	usb      map[string]int
	usbErr   error
	usbCalls []time.Time
	silent   chan struct{} // usbmux answers nothing until it closes

	phones   []*fakePhone // phones on USB with a capture device (learn_darwin_test.go)
	canLearn error        // why nothing can be learned here
	program  func(ctx context.Context, p *fakePhone) error
	memory   string        // the memory file
	lock     string        // the Mac's USB lock
	others   []*fakeHelper // the helpers of the Mac's other engine processes (usblock_darwin_test.go)

	names     map[string]string
	namesErr  error
	namesHang bool
	namesTake time.Duration // how long devicectl takes, 100 ms when 0
	lookups   int
}

// inBubble runs f with a rig, and ends its helper afterwards.
func inBubble(t *testing.T, f func(r *rig)) {
	t.Helper()
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		r := &rig{t: t, f: newFakeHelper(t), start: time.Now(), usb: map[string]int{},
			canLearn: usbreenum.ErrUnsupported, memory: filepath.Join(dir, "cache", memoryFile),
			lock: filepath.Join(dir, "usb", usbLockFile)}
		r.f.list()
		r.h = newHost(hostConfig{
			app:            func() (string, error) { return "/fake.app", nil },
			launch:         r.f.launch,
			now:            time.Now,
			sleep:          time.Sleep,
			usb:            r.listUSB,
			reenumerate:    r.reenumerate,
			canLearn:       func() error { return r.canLearn },
			lockUSB:        func() (func(), time.Time, error) { return lockUSB(r.lock) },
			memory:         func() string { return r.memory },
			connectTimeout: 10 * time.Second,
		})
		r.h.ln, r.h.dir = noListener{}, dir
		r.f.dial = func(string) (net.Conn, error) {
			mine, host := memConns()
			go r.h.handshake(host)
			return mine, nil
		}
		f(r)
		r.f.kill()
		time.Sleep(10 * time.Second) // the fake helper's goroutines end
	})
}

func (r *rig) listUSB() (map[string]int, error) {
	r.mu.Lock()
	r.usbCalls = append(r.usbCalls, time.Now())
	silent := r.silent
	r.mu.Unlock()
	if silent != nil {
		select {
		case <-silent:
		case <-time.After(5 * time.Second): // usbreenum.Devices' limit
			return nil, errors.New("usbmux did not answer within 5s")
		}
	}
	time.Sleep(10 * time.Millisecond)
	r.mu.Lock()
	defer r.mu.Unlock()
	return maps.Clone(r.usb), r.usbErr
}

// plug sets usbmux's USB devices.
func (r *rig) plug(udids ...string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.usb = map[string]int{}
	for i, u := range udids {
		r.usb[u] = i + 1
	}
}

func (r *rig) phone(udid, lockdown string) Phone {
	return Phone{UDID: udid, LockdownName: lockdown, Names: func(ctx context.Context) (map[string]string, error) {
		r.mu.Lock()
		r.lookups++
		hang, names, err, take := r.namesHang, r.names, r.namesErr, cmp.Or(r.namesTake, 100*time.Millisecond)
		r.mu.Unlock()
		if hang {
			<-ctx.Done()
			time.Sleep(time.Second) // it does not even heed its context
			return nil, ctx.Err()
		}
		time.Sleep(take)
		return names, err
	}}
}

// at runs f once d has passed since the test began.
func (r *rig) at(d time.Duration, f func()) {
	time.AfterFunc(time.Until(r.start.Add(d)), f)
}

func (r *rig) elapsed() time.Duration { return time.Since(r.start) }

// refused opens the phone, checks that it fails with reason and every one
// of texts at about the given time, and that no capture device was opened.
func (r *rig) refused(p Phone, at time.Duration, reason string, texts ...string) {
	r.t.Helper()
	d := r.h.Open(p)
	defer d.Close()
	res := d.Wait(context.Background())
	if capture.ReasonOf(res.Err, "") != reason || res.Found {
		r.t.Fatalf("%+v; want %s", res, reason)
	}
	for _, text := range append(texts, p.UDID) {
		if !strings.Contains(res.Err.Error(), text) {
			r.t.Errorf("no %q in: %v", text, res.Err)
		}
	}
	if got := r.elapsed(); got < at || got > at+600*time.Millisecond {
		r.t.Errorf("failed after %v, want %v", got, at)
	}
	if n := r.f.did(opOpen); n != 0 {
		r.t.Errorf("opened a capture device: %s", r.f.history())
	}
	synctest.Wait()
	if n := r.f.did(opClose); n != 0 || r.f.did(opUnwatch) != 1 {
		r.t.Errorf("a search that failed: %s", r.f.history())
	}
}

// captured opens the phone and checks which capture device it got and how.
func (r *rig) captured(p Phone, id, match string) *Device {
	r.t.Helper()
	d := r.h.Open(p)
	if res := d.Wait(context.Background()); res.Err != nil || res.Match != match || !res.Found {
		r.t.Fatalf("%+v; want a match by %s", res, match)
	}
	if r.f.did("open "+p.UDID+" "+id) != 1 {
		r.t.Fatalf("%s was not opened: %s", id, r.f.history())
	}
	return d
}

// U3, U4: a serial match opens at once and never asks devicectl.
func TestSearch_Serial(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		serial := strings.ReplaceAll(udidA, "-", "")
		r.f.list(captureDevice{idB, "Bench"}, captureDevice{serial, "iPhone"})
		d := r.captured(r.phone(udidA, "iPhone"), serial, matchSerial)
		if r.lookups != 0 || r.elapsed() > 200*time.Millisecond {
			t.Errorf("%d lookups, after %v", r.lookups, r.elapsed())
		}
		d.Close()
		synctest.Wait()
		if got, want := r.f.history(), "watch, unwatch, open "+udidA+" "+serial+", close "+udidA; got != want {
			t.Errorf("control ops: %s; want %s", got, want)
		}
	})
}

// U3: a lone phone named iPhone captures once the list has been quiet for
// 2 s; so does a phone with a unique name beside another.
func TestSearch_Name(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.f.list(captureDevice{idA, "iPhone"})
		defer r.captured(r.phone(udidA, "iPhone"), idA, matchName).Close()
		if got := r.elapsed(); got < quietWait || got > quietWait+200*time.Millisecond {
			t.Errorf("captured after %v", got)
		}
	})
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		r.names = map[string]string{udidA: "Bench", udidB: "Desk"}
		r.f.list(captureDevice{idB, "Desk"}, captureDevice{idA, "Bench"})
		// U4: devicectl's name wins over lockdown's old one.
		defer r.captured(r.phone(udidA, "iPhone"), idA, matchName).Close()
		if r.lookups != 1 {
			t.Errorf("%d lookups", r.lookups)
		}
	})
}

// U4: with no answer from devicectl, lockdown's name is used.
func TestSearch_LockdownName(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.namesErr = errors.New("devicectl broke")
		r.f.list(captureDevice{idA, "Bench"})
		defer r.captured(r.phone(udidA, "Bench"), idA, matchName).Close()
	})
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.f.list(captureDevice{idA, "Bench"})
		defer r.captured(Phone{UDID: udidA, LockdownName: "Bench"}, idA, matchName).Close()
	})
}

// U3: what the name cannot settle is refused, and nothing is opened.
func TestSearch_Refused(t *testing.T) {
	same := map[string]string{udidA: "Bench", udidB: "Bench"}
	for _, tc := range []struct {
		name    string
		usb     []string
		devices []captureDevice
		names   map[string]string
		then    func(r *rig)
		at      time.Duration
		reason  string
		texts   []string
	}{
		{name: "iPhone, two USB devices, one capture device", usb: []string{udidA, udidB}, devices: []captureDevice{{idB, "iPhone"}},
			at: searchWait, reason: capture.ReasonAmbiguousDeviceName, texts: []string{`"iPhone" ` + idB, udidB, "rename the phone"}},
		{name: "iPhone, one USB device, two capture devices", usb: []string{udidA}, devices: []captureDevice{{idA, "iPhone"}, {idB, "Desk"}},
			at: quietWait, reason: capture.ReasonAmbiguousDeviceName, texts: []string{"default name"}},
		{name: "iPhone, a USB device left meanwhile", usb: []string{udidA, udidB}, devices: []captureDevice{{idB, "iPhone"}},
			then: func(r *rig) { r.at(time.Second, func() { r.plug(udidA) }) },
			at:   searchWait, reason: capture.ReasonAmbiguousDeviceName, texts: []string{udidB + " (gone)"}},
		{name: "one name, both listed", usb: []string{udidA, udidB}, devices: []captureDevice{{idA, "Bench"}, {idB, "Bench"}}, names: same,
			at: quietWait, reason: capture.ReasonAmbiguousDeviceName, texts: []string{idA, idB}},
		{name: "one name, only the other's listed", usb: []string{udidA, udidB}, devices: []captureDevice{{idB, "Bench"}}, names: same,
			at: searchWait, reason: capture.ReasonAmbiguousDeviceName, texts: []string{idB}},
		{name: "one name, the other left usbmux", usb: []string{udidA, udidB}, devices: []captureDevice{{idB, "Bench"}}, names: same,
			then: func(r *rig) { r.at(500*time.Millisecond, func() { r.plug(udidA) }) },
			at:   searchWait, reason: capture.ReasonAmbiguousDeviceName, texts: []string{idB, udidB + " (gone)"}},
		{name: "not on usbmux", usb: []string{udidB}, devices: []captureDevice{{idB, "Desk"}}, names: map[string]string{udidA: "Bench", udidB: "Desk"},
			at: searchWait, reason: capture.ReasonNoCaptureDevice, texts: []string{`("Bench")`, "usbmux lists it: no;", `"Desk" ` + idB}},
		{name: "a USB device devicectl does not name", usb: []string{udidA, udidB}, devices: []captureDevice{{idA, "Bench"}, {idB, "Desk"}}, names: map[string]string{udidA: "Bench"},
			at: quietWait, reason: capture.ReasonNoCaptureDevice, texts: []string{"devicectl does not name USB device " + udidB}},
		{name: "none by 10 s", usb: []string{udidA}, names: map[string]string{udidA: "Bench"},
			at: searchWait, reason: capture.ReasonNoCaptureDevice, texts: []string{`("Bench")`, "usbmux lists it: yes", "capture devices seen: none"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				r.t = t
				r.plug(tc.usb...)
				r.names = tc.names
				r.f.list(tc.devices...)
				if tc.then != nil {
					tc.then(r)
				}
				r.refused(r.phone(udidA, "iPhone"), tc.at, tc.reason, tc.texts...)
			})
		})
	}
}

// U3: a capture device that appears at 9 s still matches.
func TestSearch_AppearsLate(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.at(9*time.Second, func() { r.f.list(captureDevice{idA, "iPhone"}) })
		defer r.captured(r.phone(udidA, "iPhone"), idA, matchName).Close()
		if got := r.elapsed(); got < searchWait || got > searchWait+200*time.Millisecond {
			t.Errorf("captured after %v", got)
		}
	})
}

// U3: a phone that leaves usbmux and returns, as the switch to capture mode
// makes it do, is waited for, not refused.
func TestSearch_PhoneReturns(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		r.names = map[string]string{udidA: "Bench", udidB: "Desk"}
		r.f.list(captureDevice{idB, "Desk"})
		r.at(time.Millisecond, func() { r.plug(udidB) })
		r.at(4*time.Second, func() { r.plug(udidA, udidB); r.f.list(captureDevice{idB, "Desk"}, captureDevice{idA, "Bench"}) })
		defer r.captured(r.phone(udidA, "Bench"), idA, matchName).Close()
		if got := r.elapsed(); got < 6*time.Second || got > 7*time.Second {
			t.Errorf("captured after %v", got)
		}
	})
}

// U4: with a devicectl that hangs the open still fails at 10 s with
// everything it saw; the opens that ask at one moment share one lookup.
func TestSearch_NamesHang(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		r.namesHang = true
		r.f.list(captureDevice{idB, "Desk"})
		r.refused(r.phone(udidA, "Bench"), searchWait, capture.ReasonNoCaptureDevice, `("Bench")`, `"Desk" `+idB, "none has that name")
		if r.lookups != 1 {
			t.Errorf("%d lookups", r.lookups)
		}
	})
}

// On a host that cannot learn, only devicectl's names tell two phones apart: a
// slow answer is waited for as long as the search lasts. A phone that is alone
// waits 3 s for it.
func TestSearch_NamesSlow(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		r.names, r.namesTake = map[string]string{udidA: "Bench", udidB: "Desk"}, 6*time.Second
		r.f.list(captureDevice{idB, "Desk"}, captureDevice{idA, "Bench"})
		defer r.captured(r.phone(udidA, "Bench"), idA, matchName).Close()
		if got := r.elapsed(); got < 6*time.Second || got > 6500*time.Millisecond || r.lookups != 1 {
			t.Errorf("captured after %v with %d lookups", got, r.lookups)
		}
	})
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		r.namesHang = true
		r.f.list(captureDevice{idB, "Desk"}, captureDevice{idA, "Bench"})
		r.refused(r.phone(udidA, "Bench"), searchWait, capture.ReasonNoCaptureDevice, "devicectl did not confirm the name: no answer")
	})
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.namesHang = true
		r.f.list(captureDevice{idA, "iPhone"})
		defer r.captured(r.phone(udidA, "iPhone"), idA, matchName).Close()
		if got := r.elapsed(); got < namesWait || got > namesWait+time.Second {
			t.Errorf("a lone phone captured after %v", got)
		}
	})
}

// U4: a search that ends before devicectl answers says so.
func TestSearch_NamesPending(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.f.noList = true
		r.at(8*time.Second, func() {
			r.f.mu.Lock()
			defer r.f.mu.Unlock()
			r.f.watched, r.f.listed = r.f.ctrl[0], []captureDevice{{idA, "Bench"}, {idB, "Desk"}}
			r.f.reportLocked()
		})
		r.namesHang = true
		r.refused(r.phone(udidA, "Bench"), searchWait, capture.ReasonNoCaptureDevice, "devicectl did not confirm the name: no answer yet")
	})
}

// U3, U4: several opens share usbmux's listings and one name lookup: no
// listing runs while the capture list changes, and one per 500 ms while it
// is quiet but not settled.
func TestSearch_SharedLookups(t *testing.T) {
	inBubble(t, func(r *rig) {
		udids := []string{udidA, udidB, udidC}
		r.plug(udids...)
		r.names = map[string]string{udidA: "1", udidB: "2", udidC: "3"}
		var opened []*Device
		for _, u := range udids {
			opened = append(opened, r.h.Open(r.phone(u, "iPhone")))
		}
		const changes = 10
		for i := range changes {
			r.at(time.Duration(i+1)*200*time.Millisecond, func() { r.f.list(captureDevice{fmt.Sprint("id", i), "Other"}) })
		}
		for i, d := range opened {
			if res := d.Wait(context.Background()); capture.ReasonOf(res.Err, "") != capture.ReasonNoCaptureDevice {
				t.Errorf("open %d: %+v", i, res)
			}
			d.Close()
		}
		if r.lookups != 1 {
			t.Errorf("%d name lookups for three opens", r.lookups)
		}
		quietAt := r.start.Add(changes*200*time.Millisecond + quietWait)
		opening, last := 0, time.Time{}
		for _, at := range r.usbCalls {
			if at.Before(quietAt) {
				opening++
				if at.After(r.start) {
					t.Errorf("a listing at %v, while the list was changing", at.Sub(r.start))
				}
				continue
			}
			if !last.IsZero() && at.Sub(last) < usbPoll && at.Sub(r.start) < searchWait {
				t.Errorf("two listings %v apart", at.Sub(last))
			}
			last = at
		}
		if opening != 1 {
			t.Errorf("%d opening listings for three opens at one moment", opening)
		}
		// 4 s to 10 s at one per 500 ms, and the one that ends the search.
		if n := len(r.usbCalls) - opening; n < 11 || n > 14 {
			t.Errorf("%d listings once quiet", n)
		}
	})
}

// A usbmux that never answers is asked one listing at a time, each given up
// after 5 s, and ends the search with its own reason, 10 s after the helper is
// ready.
func TestSearch_SilentUSB(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.silent = make(chan struct{})
		r.f.list(captureDevice{idA, "Bench"})
		r.refused(r.phone(udidA, "Bench"), usbWait+searchWait, capture.ReasonNoCaptureDevice, "usbmux lists it: no answer (none within 2s)")
		for i, at := range r.usbCalls[1:] {
			if at.Sub(r.usbCalls[i]) < 5*time.Second {
				t.Errorf("listings of a silent usbmux at %v", r.usbCalls)
			}
		}
		close(r.silent)
	})
	inBubble(t, func(r *rig) {
		r.usbErr = errors.New("connection refused")
		r.f.list(captureDevice{idA, "Bench"})
		r.refused(r.phone(udidA, "Bench"), searchWait, capture.ReasonNoCaptureDevice, "usbmux lists it: no answer (connection refused)")
	})
}

// One listing that usbmux never answers costs the opens after it nothing: the
// Host's own seam gives it up.
func TestSearch_OneListingHangs(t *testing.T) {
	list := Default().cfg.usb
	hung := make(chan struct{})
	old := usbreenum.ListUSB
	t.Cleanup(func() { usbreenum.ListUSB = old })
	inBubble(t, func(r *rig) {
		calls := 0
		release := make(chan struct{})
		usbreenum.ListUSB = func() (goios.DeviceList, error) {
			r.mu.Lock()
			calls++
			first := calls == 1
			r.mu.Unlock()
			if first {
				<-release
				close(hung)
			}
			return goios.DeviceList{DeviceList: []goios.DeviceEntry{{DeviceID: 1, Properties: goios.DeviceProperties{SerialNumber: udidA, ConnectionType: "USB"}}}}, nil
		}
		r.h.cfg.usb = list
		r.f.list(captureDevice{idA, "iPhone"})
		defer r.captured(r.phone(udidA, "iPhone"), idA, matchName).Close()
		if got := r.elapsed(); got > 6*time.Second {
			t.Errorf("captured after %v", got)
		}
		close(release)
	})
	<-hung
}

// U2: the helper is watched while any open searches, and no longer.
func TestSearch_WatchEndsWithTheLastSearch(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA, udidB)
		serial := strings.ReplaceAll(udidA, "-", "")
		r.at(time.Second, func() { r.f.list(captureDevice{serial, "Bench"}) })
		a := r.h.Open(r.phone(udidA, "Bench"))
		b := r.h.Open(r.phone(udidB, "Desk"))
		defer b.Close()
		defer a.Close()
		mustCapture(t, a)
		synctest.Wait()
		if r.f.did(opWatch) != 1 || r.f.did(opUnwatch) != 0 {
			t.Errorf("while B searches: %s", r.f.history())
		}
		b.Wait(context.Background())
		synctest.Wait()
		if r.f.did(opWatch) != 1 || r.f.did(opUnwatch) != 1 {
			t.Errorf("after both: %s", r.f.history())
		}
	})
}

// U2: an open that fails, is lost or is closed sends one close, at once and
// without waiting for the caller's Close.
func TestStop_OneClose(t *testing.T) {
	for _, tc := range []struct {
		name string
		b    deviceBehaviour
		end  func(r *rig, d *Device)
	}{
		{"refused by the helper", deviceBehaviour{unavailable: capture.ReasonNoCaptureDevice}, nil},
		{"never captures", deviceBehaviour{silent: true}, nil},
		{"found, never captures", deviceBehaviour{foundOnly: true}, nil},
		{"lost", deviceBehaviour{}, func(r *rig, _ *Device) { r.f.closeDevice(udidA) }},
		{"closed", deviceBehaviour{}, func(_ *rig, d *Device) { d.Close() }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				r.plug(udidA)
				r.f.list(captureDevice{idA, "iPhone"})
				r.f.behaviour = func(string) deviceBehaviour { return tc.b }
				d := r.h.Open(r.phone(udidA, "iPhone"))
				res := d.Wait(context.Background())
				if (res.Err == nil) != (tc.end != nil) {
					t.Fatalf("%+v", res)
				}
				if tc.b.unavailable != "" && !strings.Contains(res.Err.Error(), "its capture device left before it opened") {
					t.Errorf("%v", res.Err)
				}
				if tc.b.silent && (r.elapsed() < quietWait+openWait || !strings.Contains(res.Err.Error(), "within 15s of opening its capture device")) {
					t.Errorf("after %v: %v", r.elapsed(), res.Err)
				}
				if tc.b.foundOnly != (res.Err != nil && res.Found) {
					t.Errorf("found %v", res.Found)
				}
				if tc.end != nil {
					tc.end(r, d)
				}
				synctest.Wait()
				if r.f.did(opClose) != 1 {
					t.Errorf("before Close: %s", r.f.history())
				}
				d.Close()
				synctest.Wait()
				if r.f.did(opClose) != 1 {
					t.Errorf("after Close: %s", r.f.history())
				}
				r.h.mu.Lock()
				defer r.h.mu.Unlock()
				if len(r.h.stopping) != 0 {
					t.Error("the closed answer was not read")
				}
			})
		})
	}
}

// A new open of a phone waits for its last session to stop, for 5 s when
// the helper never says it did.
func TestStop_NewOpenWaits(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		serial := strings.ReplaceAll(udidA, "-", "")
		r.f.list(captureDevice{serial, "iPhone"})
		r.f.noClosed = true
		r.captured(r.phone(udidA, "iPhone"), serial, matchSerial).Close()
		closedAt := time.Now()
		d := r.h.Open(r.phone(udidA, "iPhone"))
		defer d.Close()
		mustCapture(t, d)
		if got := time.Since(closedAt); got < closedWait || got > closedWait+time.Second {
			t.Errorf("opened again after %v", got)
		}
	})
}

// A closed that comes after closedWait gave its stop up belongs to that stop:
// it ends no later one of the phone, neither one that waits for the gate nor
// one the helper was told of.
func TestStop_LateClosed(t *testing.T) {
	stopping := func(r *rig) bool {
		synctest.Wait()
		r.h.mu.Lock()
		defer r.h.mu.Unlock()
		return r.h.stopping[udidA] != nil
	}
	for _, told := range []bool{false, true} {
		t.Run(fmt.Sprintf("the next stop was sent %v", told), func(t *testing.T) {
			inBubble(t, func(r *rig) {
				r.plug(udidA)
				serial := strings.ReplaceAll(udidA, "-", "")
				r.f.list(captureDevice{serial, "iPhone"})
				r.f.noClosed = true
				r.captured(r.phone(udidA, "iPhone"), serial, matchSerial).Close()
				time.Sleep(closedWait + time.Second)
				d := r.h.Open(r.phone(udidA, "iPhone"))
				mustCapture(t, d)
				release := func() {}
				if !told {
					release = r.holdGate()
				}
				d.Close()
				r.f.closed(udidA) // the first stop's
				if !stopping(r) {
					t.Fatal("the late closed ended the second stop")
				}
				release()
				synctest.Wait()
				if r.f.did(opClose) != 2 {
					t.Errorf("the second stop was not sent: %s", r.f.history())
				}
				r.f.closed(udidA) // its own
				if stopping(r) {
					t.Error("its own closed did not end the second stop")
				}
			})
		})
	}
	// Neither does one that nothing asked for.
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.f.list(captureDevice{idA, "iPhone"})
		d := r.captured(r.phone(udidA, "iPhone"), idA, matchName)
		release := r.holdGate()
		d.Close()
		if r.f.closed(udidA); !stopping(r) {
			t.Error("a closed ended a stop the helper was not told of")
		}
		release()
	})
}

// U2: a context that ends closes the open, whatever phase it is in, and
// Wait returns at once; one that ends after the capture began changes
// nothing.
func TestWait_ContextEnds(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(r *rig)
		at    time.Duration
		opens int
	}{
		{"start", func(r *rig) { r.f.permission = "wait" }, 20 * time.Second, 0},
		{"first listing", func(r *rig) {
			r.silent = make(chan struct{})
			r.at(5*time.Second, func() { close(r.silent) })
		}, time.Second, 0},
		{"search", func(r *rig) { r.f.list() }, 5 * time.Second, 0},
		{"opening", func(r *rig) { r.f.behaviour = func(string) deviceBehaviour { return deviceBehaviour{foundOnly: true} } }, 5 * time.Second, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inBubble(t, func(r *rig) {
				r.plug(udidA)
				r.f.list(captureDevice{idA, "iPhone"})
				tc.setup(r)
				ctx, cancel := context.WithCancel(context.Background())
				r.at(tc.at, cancel)
				d := r.h.Open(r.phone(udidA, "iPhone"))
				res := d.Wait(ctx)
				if res.Err == nil || !strings.Contains(res.Err.Error(), "ended with its caller: context canceled") || res.Found != (tc.opens == 1) {
					t.Errorf("%+v", res)
				}
				if r.elapsed() != tc.at {
					t.Errorf("returned after %v", r.elapsed())
				}
				synctest.Wait()
				if r.f.did(opOpen) != tc.opens || r.f.did(opClose) != tc.opens {
					t.Errorf("control ops: %s", r.f.history())
				}
				r.h.mu.Lock()
				if len(r.h.devices) != 0 {
					t.Error("the open is still registered")
				}
				r.h.mu.Unlock()
				if tc.name == "start" {
					close(r.f.grant)
				}
				time.Sleep(10 * time.Second)
			})
		})
	}
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.f.list(captureDevice{idA, "iPhone"})
		ctx, cancel := context.WithCancel(context.Background())
		d := r.h.Open(r.phone(udidA, "iPhone"))
		defer d.Close()
		if res := d.Wait(ctx); res.Err != nil {
			t.Fatal(res.Err)
		}
		cancel()
		synctest.Wait()
		if st, _ := d.Session().State(); st != capture.StateCapturing {
			t.Errorf("state %v", st)
		}
		if res := d.Wait(ctx); res.Err != nil {
			t.Errorf("Wait of a capturing device: %v", res.Err)
		}
	})
}

// Wait of a device another goroutine closes answers, not hangs.
func TestWait_Closed(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		d := r.h.Open(r.phone(udidA, "iPhone"))
		r.at(time.Second, d.Close)
		if res := d.Wait(context.Background()); res.Err == nil || !strings.Contains(res.Err.Error(), "was closed") || r.elapsed() != time.Second {
			t.Errorf("%+v after %v", res, r.elapsed())
		}
	})
}

// Each phase has its own clock: a slow start leaves the search and the
// opening their full time.
func TestPhases_OwnClocks(t *testing.T) {
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.f.permission = "wait"
		r.at(110*time.Second, func() { close(r.f.grant) })
		r.at(119*time.Second, func() { r.f.list(captureDevice{idA, "iPhone"}) })
		defer r.captured(r.phone(udidA, "iPhone"), idA, matchName).Close()
	})
	inBubble(t, func(r *rig) {
		r.plug(udidA)
		r.h.cfg.app = func() (string, error) { time.Sleep(startWait + time.Second); return "", errors.New("late") }
		d := r.h.Open(r.phone(udidA, "iPhone"))
		defer d.Close()
		if res := d.Wait(context.Background()); res.Err == nil || !strings.Contains(res.Err.Error(), "the capture helper did not start within 2m0s") || r.elapsed().Round(time.Second) != startWait {
			t.Errorf("%+v after %v", res, r.elapsed())
		}
		time.Sleep(2 * time.Second)
	})
}
