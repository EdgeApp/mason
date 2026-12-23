//go:build darwin

package quicktime

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/fake"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// deviceBehaviour is what the fake helper does for one device.
type deviceBehaviour struct {
	unavailable string        // answer unavailable with this reason
	silent      bool          // never open the device connection
	foundOnly   bool          // send device-found, then nothing
	startTakes  time.Duration // from device-found to capturing; a device opened during another's never captures, as on macOS
	frames      int           // video frames to send (default 30), then idle
	floatAudio  bool          // send non-interleaved 32-bit float PCM, as some iPhone attaches do, instead of s16
	brokenAudio bool          // with floatAudio, cut every audio sample short of a whole frame
}

// fakeHelper speaks protocol 2 like MaestroDCapture: a control connection,
// then a connection per opened device sending the fake clip and PCM.
type fakeHelper struct {
	t          *testing.T
	permission string        // "" granted, "wait" (until grant), "deny"
	grant      chan struct{} // closed to grant a "wait" permission
	noConnect  int32         // launches (1-based) that never connect
	protocol   int           // hello protocol (default ProtocolVersion)
	noClosed   bool          // never answer a close
	noList     bool          // never answer a watch
	behaviour  func(udid string) deviceBehaviour
	// The permission mode: camera is the answer ("" never answers, "close"
	// closes the connection instead); waits sends waiting-permission in
	// request mode and answers once grant closes.
	camera     string
	permWaits  bool
	skipLaunch map[int32]bool // launches (1-based) that never connect, beside noConnect
	extras     [][]string     // each permission launch's extra arguments

	// dial connects to the Host (default: its unix socket).
	dial func(socket string) (net.Conn, error)

	launches atomic.Int32
	ops      chan controlOp

	mu    sync.Mutex
	ctrl  []net.Conn
	conns map[string]net.Conn
	// launchOf is the launch that opened each device connection, so a
	// helper that exits closes only its own (a late exit of the previous
	// launch must not close the next launch's connections).
	launchOf map[string]int
	listed   []captureDevice // the capture devices the helper sees
	starting int             // devices between their open and capturing
	watched  net.Conn        // the control connection watching them, or nil
	log      []string        // every control op, as "op udid id"
}

// fakeListed are the capture devices a fake helper sees unless a test sets
// others: IDs that match the tests' UDIDs by serial.
var fakeListed = []captureDevice{{"A", "Phone A"}, {"B", "Phone B"}, {"C", "Phone C"}, {"D", "Phone D"},
	{"found", "found"}, {"00008110EXAMPLE000000001", "iPhone13Pro"}}

func newFakeHelper(t *testing.T) *fakeHelper {
	return &fakeHelper{t: t, grant: make(chan struct{}), ops: make(chan controlOp, 64), conns: map[string]net.Conn{}, launchOf: map[string]int{}, listed: fakeListed,
		dial:      func(socket string) (net.Conn, error) { return net.Dial("unix", socket) },
		behaviour: func(string) deviceBehaviour { return deviceBehaviour{} }}
}

// launch is the Host's launch seam.
func (f *fakeHelper) launch(app, socket string) error {
	n := f.launches.Add(1)
	if n <= f.noConnect || f.skipLaunch[n] {
		return nil
	}
	go f.run(socket, int(n))
	return nil
}

// launchPermission is the permission calls' launch seam.
func (f *fakeHelper) launchPermission(app, socket string, extra ...string) error {
	n := f.launches.Add(1)
	f.mu.Lock()
	f.extras = append(f.extras, extra)
	f.mu.Unlock()
	if n <= f.noConnect || f.skipLaunch[n] {
		return nil
	}
	mode := ""
	if len(extra) == 2 && extra[0] == "--permission" {
		mode = extra[1]
	}
	go f.runPermission(socket, int(n), mode)
	return nil
}

// runPermission is MaestroDCapture --permission <mode>.
func (f *fakeHelper) runPermission(socket string, pid int, mode string) {
	c, err := f.dial(socket)
	if err != nil {
		return
	}
	defer c.Close()
	_ = writeFrame(c, statusFrame(status{State: stateHello, Protocol: ProtocolVersion, PID: pid, Version: "fake"}))
	switch f.camera {
	case "":
		_, _ = c.Read(make([]byte, 1)) // until the caller closes
		return
	case "close":
		return
	}
	if mode == "request" && f.permWaits {
		_ = writeFrame(c, statusFrame(status{State: stateWaitingPermission}))
		<-f.grant
	}
	_ = writeFrame(c, statusFrame(status{State: statePermission, Camera: f.camera}))
}

func (f *fakeHelper) run(socket string, pid int) {
	c, err := f.dial(socket)
	if err != nil {
		f.t.Errorf("fake helper: %v", err)
		return
	}
	f.mu.Lock()
	f.ctrl = append(f.ctrl, c)
	f.mu.Unlock()
	proto := f.protocol
	if proto == 0 {
		proto = ProtocolVersion
	}
	_ = writeFrame(c, statusFrame(status{State: stateHello, Protocol: proto, PID: pid, Version: "fake"}))
	switch f.permission {
	case "wait":
		_ = writeFrame(c, statusFrame(status{State: stateWaitingPermission}))
		<-f.grant
	case "deny":
		_ = writeFrame(c, statusFrame(status{State: stateUnavailable, Reason: capture.ReasonCameraPermission, Message: "denied"}))
		_ = c.Close()
		return
	}
	_ = writeFrame(c, statusFrame(status{State: stateReady}))
	sc := bufio.NewScanner(c)
	for sc.Scan() {
		var op controlOp
		if json.Unmarshal(sc.Bytes(), &op) != nil {
			continue
		}
		select {
		case f.ops <- op:
		default:
		}
		f.mu.Lock()
		f.log = append(f.log, strings.TrimSpace(op.Op+" "+op.UDID+" "+op.ID))
		f.mu.Unlock()
		switch op.Op {
		case opWatch:
			if !f.noList {
				f.mu.Lock()
				f.watched = c
				f.reportLocked()
				f.mu.Unlock()
			}
		case opUnwatch:
			f.mu.Lock()
			f.watched = nil
			f.mu.Unlock()
		case opOpen:
			go f.device(socket, op.UDID, op.ID, pid)
		case opClose:
			f.closeDevice(op.UDID)
			if !f.noClosed {
				_ = writeFrame(c, statusFrame(status{State: stateClosed, UDID: op.UDID}))
			}
		}
	}
	// The control connection closed: the helper exits.
	f.mu.Lock()
	for udid, dc := range f.conns {
		if f.launchOf[udid] == pid {
			_ = dc.Close()
			delete(f.conns, udid)
		}
	}
	f.mu.Unlock()
}

// list changes the capture devices the helper sees.
func (f *fakeHelper) list(devices ...captureDevice) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listed = devices
	f.reportLocked()
}

func (f *fakeHelper) reportLocked() {
	if f.watched != nil {
		_ = writeFrame(f.watched, statusFrame(status{State: stateDevices, Devices: f.listed}))
	}
}

// closed answers a close of udid, for a helper that does not do so itself.
func (f *fakeHelper) closed(udid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_ = writeFrame(f.ctrl[0], statusFrame(status{State: stateClosed, UDID: udid}))
}

// did counts the control ops the helper got that begin with prefix.
func (f *fakeHelper) did(prefix string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, l := range f.log {
		if strings.HasPrefix(l, prefix) {
			n++
		}
	}
	return n
}

// history is every control op the helper got, in order.
func (f *fakeHelper) history() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.log, ", ")
}

func (f *fakeHelper) closeDevice(udid string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if dc := f.conns[udid]; dc != nil {
		_ = dc.Close()
		delete(f.conns, udid)
	}
}

// kill ends the helper: every connection closes.
func (f *fakeHelper) kill() {
	f.mu.Lock()
	ctrl := f.ctrl
	f.ctrl = nil
	f.mu.Unlock()
	for _, c := range ctrl {
		_ = c.Close()
	}
}

func (f *fakeHelper) device(socket, udid, id string, launch int) {
	f.mu.Lock()
	listed := slices.ContainsFunc(f.listed, func(d captureDevice) bool { return d.ID == id })
	f.mu.Unlock()
	b := f.behaviour(udid)
	if !listed { // MaestroDCapture looks once
		b = deviceBehaviour{unavailable: capture.ReasonNoCaptureDevice}
	}
	if b.silent {
		return
	}
	c, err := f.dial(socket)
	if err != nil {
		return
	}
	f.mu.Lock()
	f.conns[udid] = c
	f.launchOf[udid] = launch
	f.mu.Unlock()
	send := func(fr frame) bool { return writeFrame(c, fr) == nil }
	send(statusFrame(status{State: stateHello, UDID: udid}))
	if b.unavailable != "" {
		send(statusFrame(status{State: stateUnavailable, Reason: b.unavailable, Message: "fake " + b.unavailable}))
		_ = c.Close()
		return
	}
	send(statusFrame(status{State: stateDeviceFound, Message: "fake device"}))
	if b.foundOnly {
		return
	}
	if b.startTakes > 0 {
		f.mu.Lock()
		overlaps := f.starting > 0
		f.starting++
		f.mu.Unlock()
		time.Sleep(b.startTakes)
		f.mu.Lock()
		f.starting--
		f.mu.Unlock()
		if overlaps {
			return
		}
	}
	format, frames, err := fake.ParseClip(fake.Clip())
	if err != nil {
		f.t.Error(err)
		return
	}
	n := b.frames
	if n == 0 {
		n = 30
	}
	pcm, bits, aflags := fake.PCM(), 16, uint32(lpcmFlags)
	if b.floatAudio {
		pcm, bits, aflags = fake.FloatPCM(), 32, floatFlags|asbdIsNonInterleaved
	}
	audioChunk := 48000 / 60 * 2 * bits / 8 // one 60 fps frame of 48 kHz stereo
	if !send(frame{typ: frameAudioConfig, payload: audioConfigPayload(48000, 2, bits, aflags)}) ||
		!send(frame{typ: frameVideoConfig, payload: videoConfigPayload(format)}) ||
		!send(statusFrame(status{State: stateCapturing})) {
		return
	}
	for k := 0; k < n; k++ {
		fr := frames[k%len(frames)]
		pts := time.Duration(k) * time.Second / 60
		flags := uint8(0)
		if fr.Key {
			flags = flagSync
		}
		off := (k * audioChunk) % (len(pcm) - audioChunk)
		if !send(frame{typ: frameVideoSample, flags: flags, pts: pts, payload: fr.Data}) ||
			!send(frame{typ: frameAudioSample, pts: pts, payload: audioPayload(pcm[off:off+audioChunk], b.floatAudio, bits/8)[:audioChunk-b2i(b.brokenAudio)]}) {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

// waitOp waits for a control op.
func (f *fakeHelper) waitOp(t *testing.T, op, udid string) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case o := <-f.ops:
			if o.Op == op && o.UDID == udid {
				return
			}
		case <-deadline:
			t.Fatalf("no %s %s on the control connection", op, udid)
		}
	}
}

// testHost is a Host on a short socket directory, launching the fake
// helper, with the waits shortened.
func testHost(t *testing.T, f *fakeHelper) *Host {
	t.Helper()
	tmp, err := os.MkdirTemp("/tmp", "qt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(tmp) })
	shortWaits(t, 5*time.Second, 2*time.Second)
	h := newHost(hostConfig{
		app:            func() (string, error) { return "/fake/MaestroDCapture.app", nil },
		launch:         f.launch,
		tmpDir:         func() string { return tmp },
		now:            time.Now,
		sleep:          func(time.Duration) {},
		usb:            func() (map[string]int, error) { return map[string]int{"A": 1}, nil },
		canLearn:       func() error { return usbreenum.ErrUnsupported },
		lockUSB:        func() (func(), time.Time, error) { return lockUSB(filepath.Join(tmp, "usb", usbLockFile)) },
		memory:         func() string { return filepath.Join(tmp, memoryFile) },
		connectTimeout: 2 * time.Second,
	})
	t.Cleanup(func() {
		f.kill()
		h.mu.Lock()
		if h.ln != nil {
			h.ln.Close()
		}
		h.mu.Unlock()
	})
	return h
}

// shortWaits shortens the start and opening phases.
func shortWaits(t *testing.T, start, open time.Duration) {
	oldStart, oldOpen := startWait, openWait
	startWait, openWait = start, open
	t.Cleanup(func() { startWait, openWait = oldStart, oldOpen })
}

// audioPayload is an interleaved stereo chunk as the helper sends it: as is,
// or split into its two planes (all left samples, then all right) when the
// device delivers non-interleaved audio.
func audioPayload(chunk []byte, planar bool, width int) []byte {
	if !planar {
		return chunk
	}
	frames := len(chunk) / (2 * width)
	out := make([]byte, len(chunk))
	for i := 0; i < frames; i++ {
		for c := 0; c < 2; c++ {
			copy(out[(c*frames+i)*width:], chunk[(2*i+c)*width:(2*i+c+1)*width])
		}
	}
	return out
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}
