//go:build darwin

package quicktime

// The live tests capture real iPhones and iPads over USB: MASON_QUICKTIME_UDIDS
// names them, comma-separated, and every other phone on the Mac should be
// free, since starting the capture helper can re-enumerate them all. The test
// binary runs from <home>/bin with mason-usb-reenumerate beside it and
// drivers/ios/MaestroDCapture in <home>/drivers/ios, in the Mac's GUI
// session. <home>/cache/capture-devices.json is the memory: remove it to
// learn the phones again. The first keyframe of the nth phone goes to
// <home>/out/<n>.h264.

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

func liveUDIDs(t *testing.T) []string {
	t.Helper()
	list := os.Getenv("MASON_QUICKTIME_UDIDS")
	if list == "" {
		t.Skip("MASON_QUICKTIME_UDIDS is not set")
	}
	return strings.Split(list, ",")
}

// livePhone is the phone as the attach describes it.
func livePhone(t *testing.T, udid string) Phone {
	t.Helper()
	p := Phone{UDID: udid, Names: wda.DevicectlNames}
	list, err := goios.ListDevices()
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range list.DeviceList {
		if d.Properties.SerialNumber == udid && d.Properties.ConnectionType == "USB" {
			v, err := goios.GetValues(d)
			if err != nil {
				t.Fatalf("lockdown of %s: %v", udid, err)
			}
			p.LockdownName = v.Value.DeviceName
			t.Logf("%s: iOS %s, lockdown name %q", udid, v.Value.ProductVersion, p.LockdownName)
			return p
		}
	}
	t.Fatalf("%s is not on USB", udid)
	return p
}

func liveListing(t *testing.T) map[string]int {
	t.Helper()
	m, err := usbreenum.Devices()
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// liveCapture is a phone that captures, and what it delivered.
type liveCapture struct {
	dev    *Device
	frames atomic.Int64
	saved  chan error
}

// follow counts the phone's frames, and writes the first keyframe with its
// parameter sets to path.
func (c *liveCapture) follow(t *testing.T, path string) {
	t.Helper()
	sub, err := c.dev.Session().Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	c.saved = make(chan error, 1)
	go func() {
		var sets [][]byte
		saved := false
		for p := range sub.Packets() {
			switch {
			case p.Kind == capture.VideoConfig:
				sets = append(append([][]byte(nil), p.Video.SPS...), p.Video.PPS...)
			case p.Kind == capture.Video:
				c.frames.Add(1)
				if p.Key && !saved {
					saved = true
					c.saved <- os.WriteFile(path, annexB(sets, p.Data), 0o600)
				}
			}
		}
	}()
}

// annexB is one AVCC sample (4-byte lengths) after its parameter sets, with
// start codes.
func annexB(sets [][]byte, sample []byte) []byte {
	var out bytes.Buffer
	nal := func(b []byte) { out.Write([]byte{0, 0, 0, 1}); out.Write(b) }
	for _, s := range sets {
		nal(s)
	}
	for len(sample) >= 4 {
		n := int(binary.BigEndian.Uint32(sample))
		if sample = sample[4:]; n > len(sample) {
			break
		}
		nal(sample[:n])
		sample = sample[n:]
	}
	return out.Bytes()
}

// E1, E2: each phone captures from its own capture device, opened one after
// another, or together with MASON_QUICKTIME_TOGETHER=1. A phone that is not
// remembered is re-enumerated once, and no other phone leaves USB.
func TestLiveIdentity(t *testing.T) {
	udids := liveUDIDs(t)
	together := os.Getenv("MASON_QUICKTIME_TOGETHER") == "1"
	log := logTo(t)
	defer func() { t.Logf("the engine's log:\n%s", log()) }()
	out := filepath.Join(config.GetHome(), "out")
	if err := os.MkdirAll(out, 0o755); err != nil {
		t.Fatal(err)
	}
	memory := Default().cfg.memory()
	remembered := readMemory(memory)
	runs := 0
	var phones []Phone
	for _, udid := range udids {
		phones = append(phones, livePhone(t, udid))
		if remembered[udid].Capture == "" {
			runs++
		}
	}
	t.Logf("%d of %d phones are remembered", len(udids)-runs, len(udids))

	open := make([]*liveCapture, len(phones))
	defer func() {
		for _, c := range open {
			if c != nil {
				c.dev.Close()
			}
		}
	}()
	began := time.Now()
	finish := func(i int) {
		c := open[i]
		res := c.dev.Wait(context.Background())
		if res.Err != nil {
			t.Fatalf("%s after %s: %v", udids[i], time.Since(began).Round(time.Millisecond), res.Err)
		}
		t.Logf("%s: match %s, capture device %s, capturing after %s", udids[i], res.Match, readMemory(memory)[udids[i]].Capture, time.Since(began).Round(time.Millisecond))
		if res.Match != matchLearned {
			t.Errorf("%s: match %s, want %s", udids[i], res.Match, matchLearned)
		}
		c.follow(t, filepath.Join(out, fmt.Sprintf("%d.h264", i+1)))
		select {
		case err := <-c.saved:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(15 * time.Second):
			t.Fatalf("%s sent no keyframe", udids[i])
		}
	}
	if together {
		// Opening its capture device can move a phone once itself, so each
		// phone's DeviceID counts from when it captures.
		captured := make([]chan int, len(phones))
		for i, p := range phones {
			dev, ch := Open(p), make(chan int, 1)
			open[i], captured[i] = &liveCapture{dev: dev}, ch
			go func() {
				dev.Wait(context.Background())
				m, _ := usbreenum.Devices()
				ch <- m[p.UDID]
			}()
		}
		for i := range phones {
			finish(i)
		}
		after := liveListing(t)
		for i, udid := range udids {
			id := <-captured[i]
			t.Logf("usbmux DeviceID of %s once it captured: %d; once all did: %d", udid, id, after[udid])
			if id == 0 || after[udid] != id {
				t.Errorf("%s moved on USB while the others started", udid)
			}
		}
	} else {
		for i, p := range phones {
			before := liveListing(t)
			frames := make([]int64, i)
			for j := range frames {
				frames[j] = open[j].frames.Load()
			}
			open[i] = &liveCapture{dev: Open(p)}
			finish(i)
			after := liveListing(t)
			t.Logf("usbmux DeviceIDs before %s: %v; after: %v", p.UDID, before, after)
			for j := range frames {
				got := open[j].frames.Load() - frames[j]
				t.Logf("%s delivered %d frames meanwhile", udids[j], got)
				if got == 0 {
					t.Errorf("%s delivered nothing while %s started", udids[j], p.UDID)
				}
			}
			// The first open starts the helper, which can move every phone.
			for udid, id := range before {
				if i > 0 && udid != p.UDID && after[udid] != id {
					t.Errorf("%s: DeviceID %d became %d while %s started", udid, id, after[udid], p.UDID)
				}
			}
		}
	}
	ids := map[string]string{}
	for udid, e := range readMemory(memory) {
		if other := ids[e.Capture]; other != "" {
			t.Errorf("%s and %s have one capture device", udid, other)
		}
		ids[e.Capture] = udid
	}
	if got := strings.Count(log(), "re-enumerated on USB to learn"); got != runs {
		t.Errorf("%d re-enumerations, want %d", got, runs)
	}
}

// E4: a phone that is not attached fails with what was searched and seen, and
// nothing is re-enumerated for it.
func TestLiveUnknownPhone(t *testing.T) {
	udids := liveUDIDs(t)
	log := logTo(t)
	defer func() { t.Logf("the engine's log:\n%s", log()) }()
	const unknown = "00008120-000A11CE0000B0B1"
	h := Default()
	h.cfg.reenumerate = func(context.Context, string) (usbreenum.Result, error) {
		t.Error("it was re-enumerated")
		return usbreenum.Result{}, usbreenum.ErrNotStarted
	}
	d := Open(Phone{UDID: unknown, LockdownName: "iPhone", Names: wda.DevicectlNames})
	defer d.Close()
	settled := make(chan map[string]int, 1)
	var ready time.Time
	go func() {
		for {
			h.mu.Lock()
			ok, ch := h.helper != nil && h.helper.ready, h.changed
			h.mu.Unlock()
			if ok {
				break
			}
			select {
			case <-ch:
			case <-d.Session().RunDone():
				settled <- nil
				return
			}
		}
		ready = time.Now()
		time.Sleep(3 * time.Second)
		m, _ := usbreenum.Devices()
		settled <- m
	}()
	res := d.Wait(context.Background())
	before := <-settled
	took := time.Since(ready).Round(time.Millisecond)
	after := liveListing(t)
	t.Logf("%s after the helper was ready: found=%v: %v", took, res.Found, res.Err)
	t.Logf("usbmux DeviceIDs 3 s after the helper was ready: %v; at the end: %v", before, after)
	if capture.ReasonOf(res.Err, "") != capture.ReasonNoCaptureDevice || res.Found || took > 15*time.Second {
		t.Fatalf("%+v after %s", res, took)
	}
	msg := res.Err.Error()
	for _, text := range append(udids, unknown, "usbmux lists it: no;") {
		if !strings.Contains(msg, text) {
			t.Errorf("the message has no %s", text)
		}
	}
	h.mu.Lock()
	seen := len(d.src.ev.seen)
	h.mu.Unlock()
	if seen < len(udids) {
		t.Errorf("%d capture devices seen, want %d", seen, len(udids))
	}
	if !maps.Equal(before, after) {
		t.Error("a DeviceID changed")
	}
}
