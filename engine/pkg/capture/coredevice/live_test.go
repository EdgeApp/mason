package coredevice

import (
	"bytes"
	"context"
	"encoding/binary"
	"flag"
	"math"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/xpc"
	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/internal/probetest"
	"github.com/google/uuid"
)

// The live tests talk to a real device: MASON_COREDEVICE_UDID names an
// iPhone or iPad on iOS 27 or later whose CoreDevice tunnel is up on this
// Mac. MASON_COREDEVICE_OLD_UDID, when set, names one below iOS 27 for the
// refusal fixture. With -update they rewrite testdata, scrubbed of the
// devices' identities.

var update = flag.Bool("update", false, "rewrite testdata from the live device")

// fakeUDID replaces the device's UDID in fixtures.
const fakeUDID = "00008120-000A11CE0000B0B1"

func liveUDID(t *testing.T) string {
	t.Helper()
	udid := os.Getenv("MASON_COREDEVICE_UDID")
	if udid == "" {
		t.Skip("MASON_COREDEVICE_UDID is not set")
	}
	return udid
}

// recorder keeps every reply a controller reads, by action.
type recorder struct {
	xpcCaller
	last xpcMessage
}

func (r *recorder) readMessage(timeout time.Duration) (xpcMessage, error) {
	m, err := r.xpcCaller.readMessage(timeout)
	if err == nil && len(m.Body) > 0 {
		r.last = m
	}
	return m, err
}

// scrub replaces identities in v: the UDID wherever it appears, and the
// values of keys that name a serial number, chip id or hardware address.
func scrub(v any, udid string) any {
	switch x := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, val := range x {
			if sensitiveKey(k) {
				switch val.(type) {
				case string:
					out[k] = "SCRUBBED"
				case uint64:
					out[k] = uint64(1)
				case int64:
					out[k] = int64(1)
				case []byte:
					out[k] = []byte("SCRUBBED")
				default:
					out[k] = "SCRUBBED"
				}
				continue
			}
			out[k] = scrub(val, udid)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = scrub(val, udid)
		}
		return out
	case string:
		return strings.ReplaceAll(strings.ReplaceAll(x, udid, fakeUDID), strings.ReplaceAll(udid, "-", ""), strings.ReplaceAll(fakeUDID, "-", ""))
	}
	return v
}

func sensitiveKey(k string) bool {
	if strings.HasSuffix(k, "UUID") { // the device's and its boot session's
		return true
	}
	l := strings.ToLower(k)
	for _, s := range []string{"framebuffermask", "serial", "ecid", "chipid", "macaddress", "wifiaddress", "bluetoothaddress", "ethernetaddress", "imei", "meid", "phonenumber", "devicename", "hostname"} {
		if strings.Contains(l, s) {
			return true
		}
	}
	return false
}

// writeFixture writes body as one RemoteXPC message, scrubbed.
func writeFixture(t *testing.T, name string, flags uint32, id uint64, body map[string]any, udid string) {
	t.Helper()
	var buf bytes.Buffer
	clean, _ := scrub(body, udid).(map[string]any)
	if err := xpc.EncodeMessage(&buf, xpc.Message{Flags: flags, Id: id, Body: clean}); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(buf.Bytes(), []byte(udid)) {
		t.Fatalf("%s still holds the UDID", name)
	}
	if err := os.WriteFile(filepath.Join("testdata", name), buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote testdata/%s (%d bytes)", name, buf.Len())
}

func liveService(t *testing.T, udid string) *service {
	t.Helper()
	t0 := time.Now()
	eps, _ := remotedEndpoints(context.Background())
	t.Logf("service directory candidates %v (%v)", eps, time.Since(t0).Round(time.Millisecond))
	svc, err := dialService(context.Background(), tunnelDialer, func(context.Context) ([]netip.AddrPort, error) { return eps, nil }, udid)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("connected in %v", time.Since(t0).Round(time.Millisecond))
	return svc
}

func TestLiveDisplayService(t *testing.T) {
	udid := liveUDID(t)

	// The handshake, as the service directory sends it.
	if *update {
		var rsd *xpcConn
		var addr string
		eps, _ := remotedEndpoints(context.Background())
		for _, ep := range eps {
			x, dir, err := readDirectory(context.Background(), &net.Dialer{}, ep.String())
			if err == nil && dir.UDID == udid {
				rsd, addr = x, ep.String()
				break
			}
			if err == nil {
				_ = x.Close()
			}
		}
		if rsd == nil {
			t.Fatal("no service directory")
		}
		_ = rsd.Close()
		// Read it again raw, to record the message itself.
		conn, err := net.DialTimeout("tcp", addr, dialTimeout)
		if err != nil {
			t.Fatal(err)
		}
		x, err := newXPCConn(conn)
		if err != nil {
			t.Fatal(err)
		}
		for {
			m, err := x.readMessage(handshakeTimeout)
			if err != nil {
				t.Fatal(err)
			}
			if m.Body["MessageType"] != nil {
				writeFixture(t, "rsd-handshake.xpc", m.Flags, m.ID, m.Body, udid)
				break
			}
		}
		_ = x.Close()
	}

	svc := liveService(t, udid)
	defer svc.Close()
	t.Logf("display service: Mac %v, device %v", svc.Local, svc.Remote)
	rec := &recorder{xpcCaller: svc.ctrl}
	ctl := &controller{c: rec, udid: udid}

	info, err := ctl.supportInfo()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("support: %+v mirrored=%v", info, info.Mirrored())
	if !info.Mirrored() {
		t.Fatal("the device does not offer the mirrored stream")
	}
	if *update {
		writeFixture(t, "support-info.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}

	udp, err := net.ListenUDP("udp6", &net.UDPAddr{IP: svc.Local})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	const ssrc = 0x4D41534F // "MASO"
	callID := "6F1C2E8A-3B4D-4E5F-8A9B-0C1D2E3F4A5B"
	offer, err := buildOffer(callID, ssrc, false)
	if err != nil {
		t.Fatal(err)
	}
	if *update {
		if err := os.WriteFile("testdata/offer-video.bplist", offer, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	client := uuid.MustParse("0b5e7c6a-1d2f-4a3b-9c8d-7e6f5a4b3c2d")
	a, err := ctl.start(startRequest{
		Offer: offer, ClientSessionID: client, DisplayID: 1,
		ReceiverIP: svc.Local.String(), ReceiverPort: udp.LocalAddr().(*net.UDPAddr).Port, SenderIP: svc.Remote.String(),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("answer: %+v", a)
	if *update {
		writeFixture(t, "start-video.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}

	// The first datagram proves the device streams to us.
	_ = udp.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 65536)
	n, from, err := udp.ReadFromUDP(buf)
	if err != nil {
		t.Fatalf("no RTP within 5 s: %v", err)
	}
	t.Logf("first datagram: %d bytes from %v, payload type %d", n, from, buf[1]&0x7f)

	st, err := ctl.status()
	if err != nil {
		t.Fatal(err)
	}
	ours, other := st.find(ssrc)
	t.Logf("status: %+v ours=%v other=%v", st, ours, other)
	if !ours {
		t.Fatal("the status does not list our session")
	}
	if *update {
		writeFixture(t, "status-ours.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}

	// Another client's start replaces ours, as Xcode Device Hub's does.
	other2 := liveService(t, udid)
	defer other2.Close()
	orec := &recorder{xpcCaller: other2.ctrl}
	octl := &controller{c: orec, udid: udid}
	oudp, err := net.ListenUDP("udp6", &net.UDPAddr{IP: other2.Local})
	if err != nil {
		t.Fatal(err)
	}
	defer oudp.Close()
	const otherSSRC = 0x4F544852 // "OTHR"
	ooffer, _ := buildOffer("1A2B3C4D-5E6F-4A1B-8C2D-3E4F5A6B7C8D", otherSSRC, false)
	if _, err := octl.start(startRequest{
		Offer: ooffer, ClientSessionID: uuid.MustParse("9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"), DisplayID: 1,
		ReceiverIP: other2.Local.String(), ReceiverPort: oudp.LocalAddr().(*net.UDPAddr).Port, SenderIP: other2.Remote.String(),
	}); err != nil {
		t.Fatal(err)
	}
	st, err = ctl.status()
	if err != nil {
		t.Fatal(err)
	}
	ours, other = st.find(ssrc)
	t.Logf("after another client's start: ours=%v other=%v", ours, other)
	if ours || !other {
		t.Fatalf("expected our session replaced by another video session, got ours=%v other=%v", ours, other)
	}
	if *update {
		writeFixture(t, "status-replaced.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}

	// Stop names only the other session's SSRC here: our own is gone.
	t0 := time.Now()
	stopped, err := octl.stop(otherSSRC)
	t.Logf("stop took %v", time.Since(t0).Round(time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("stopped %v", stopped)
	if len(stopped) != 1 || stopped[0] != otherSSRC {
		t.Fatalf("stop: got %v", stopped)
	}
	if *update {
		writeFixture(t, "stop.xpc", orec.last.Flags, orec.last.ID, orec.last.Body, udid)
	}
	st, err = ctl.status()
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Sessions) != 0 {
		t.Fatalf("sessions left after stop: %+v", st.Sessions)
	}
}

// TestLiveTooOld records the refusal of a device below iOS 27.
// TestLiveDisplayInfo reads the primary display's turn. With -update it
// records the reply; turn the device's interface to landscape first (an
// app that turns, held in landscape) so the fixture holds rot270.
func TestLiveDisplayInfo(t *testing.T) {
	udid := liveUDID(t)
	svc := liveService(t, udid)
	defer svc.Close()
	c, err := svc.open(context.Background(), deviceInfoService)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	rec := &recorder{xpcCaller: c}
	out, err := (&controller{c: rec, udid: udid}).call(featureDisplayInfo, "", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("display %d turned %d degrees", streamDisplayID, displayRotation(out, streamDisplayID))
	if got := liveDisplay(t, udid).rotation; got != displayRotation(out, streamDisplayID) {
		t.Fatalf("a second read gave %d", got)
	}
	if *update {
		writeFixture(t, "display-info.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}
}

func TestLiveTooOld(t *testing.T) {
	udid := os.Getenv("MASON_COREDEVICE_OLD_UDID")
	if udid == "" {
		t.Skip("MASON_COREDEVICE_OLD_UDID is not set")
	}
	svc := liveService(t, udid)
	defer svc.Close()
	rec := &recorder{xpcCaller: svc.ctrl}
	ctl := &controller{c: rec, udid: udid}
	info, err := ctl.supportInfo()
	t.Logf("support info: %+v %v", info, err)
	if *update {
		writeFixture(t, "support-info-too-old.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}
	offer, _ := buildOffer("6F1C2E8A-3B4D-4E5F-8A9B-0C1D2E3F4A5B", 0x4D41534F, false)
	_, err = ctl.start(startRequest{Offer: offer, ClientSessionID: uuid.New(), DisplayID: 1,
		ReceiverIP: svc.Local.String(), ReceiverPort: 9, SenderIP: svc.Remote.String()})
	t.Logf("start: %v", err)
	ce, ok := err.(*controlError)
	if !ok || ce.Code != codeTooOld {
		t.Fatalf("expected CoreDevice error %d, got %v", codeTooOld, err)
	}
	if *update {
		writeFixture(t, "start-too-old.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)
	}
}

// rtpRecord is one datagram of a recording: when it arrived, after the
// first, and its bytes.
type rtpRecord struct {
	At   time.Duration
	Data []byte
}

// writeRecording writes datagrams as testdata/<name>: per datagram a
// 4-byte big-endian arrival offset in microseconds, a 2-byte length and the
// bytes.
func writeRecording(t *testing.T, name string, recs []rtpRecord) {
	t.Helper()
	var buf bytes.Buffer
	for _, r := range recs {
		var h [6]byte
		binary.BigEndian.PutUint32(h[:], uint32(r.At/time.Microsecond))
		binary.BigEndian.PutUint16(h[4:], uint16(len(r.Data)))
		buf.Write(h[:])
		buf.Write(r.Data)
	}
	if err := os.WriteFile(filepath.Join("testdata", name), buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote testdata/%s (%d datagrams, %d bytes)", name, len(recs), buf.Len())
}

// devicectl runs a devicectl command against udid, for the live tests'
// screen motion.
func devicectl(t *testing.T, udid string, args ...string) {
	t.Helper()
	// devicectl device <group> <command> --device <udid> -q <rest>
	argv := append([]string{"devicectl", "device"}, args[:2]...)
	argv = append(argv, "--device", udid, "-q")
	cmd := exec.Command("xcrun", append(argv, args[2:]...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Logf("devicectl %v: %v: %s", args, err, out)
	}
}

// recordSeconds is the length of the video recording.
const recordSeconds = 3

// TestLiveRecordVideo records the device's video stream while the screen
// moves, stays still, and moves again, into testdata/video.rtp. It sends a
// receiver report and SDES every second, as the source does.
func TestLiveRecordVideo(t *testing.T) {
	udid := liveUDID(t)
	if !*update {
		t.Skip("records only with -update")
	}
	svc := liveService(t, udid)
	defer svc.Close()
	ctl := &controller{c: svc.ctrl, udid: udid}
	udp, err := net.ListenUDP("udp6", &net.UDPAddr{IP: svc.Local})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	const ssrc = 0x4D41534F
	offer, _ := buildOffer("6F1C2E8A-3B4D-4E5F-8A9B-0C1D2E3F4A5B", ssrc, false)
	devicectl(t, udid, "process", "launch", "--terminate-existing", "com.apple.Preferences")
	a, err := ctl.start(startRequest{Offer: offer, ClientSessionID: uuid.New(), DisplayID: 1,
		ReceiverIP: svc.Local.String(), ReceiverPort: udp.LocalAddr().(*net.UDPAddr).Port, SenderIP: svc.Remote.String()})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = ctl.stop(ssrc) }()
	t.Logf("answer %+v", a)

	var mu sync.Mutex
	var recs []rtpRecord
	var highest uint32
	t0 := time.Now()
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 65536)
		for {
			_ = udp.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
			n, _, err := udp.ReadFromUDP(buf)
			if err != nil {
				if time.Since(t0) > recordSeconds*time.Second {
					return
				}
				continue
			}
			mu.Lock()
			if time.Since(t0) > recordSeconds*time.Second {
				mu.Unlock()
				return
			}
			if pt := buf[1] & 0x7f; pt < 64 || pt > 95 {
				highest = uint32(binary.BigEndian.Uint16(buf[2:]))
			}
			recs = append(recs, rtpRecord{At: time.Since(t0), Data: append([]byte(nil), buf[:n]...)})
			mu.Unlock()
		}
	}()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	motion := map[int]string{1: "com.apple.mobilesafari"}
	for i := 0; i < recordSeconds; i++ {
		if app, ok := motion[i]; ok {
			devicectl(t, udid, "process", "launch", "--terminate-existing", app)
		}
		<-tick.C
		mu.Lock()
		h := highest
		mu.Unlock()
		rr := make([]byte, 0, 44)
		rr = append(rr, 0x81, 0xC9, 0, 7)
		rr = binary.BigEndian.AppendUint32(rr, ssrc)
		rr = binary.BigEndian.AppendUint32(rr, a.DeviceSSRC)
		rr = append(rr, 0, 0, 0, 0)
		rr = binary.BigEndian.AppendUint32(rr, h)
		rr = append(rr, make([]byte, 12)...)
		rr = append(rr, 0x81, 0xCA, 0, 2)
		rr = binary.BigEndian.AppendUint32(rr, ssrc)
		rr = append(rr, 1, 0, 0, 0)
		if _, err := udp.WriteToUDP(rr, a.Sender); err != nil {
			t.Logf("report: %v", err)
		}
	}
	<-done
	writeRecording(t, "video.rtp", recs)
}

// TestLiveRecordAudio records the device's audio stream into
// testdata/audio.rtp and its start reply into start-audio.xpc. With
// MASON_COREDEVICE_TONE_URL set, Safari on the device first opens that URL
// (a tone the Mac serves), so the recording carries sound, not the frames
// the device sends in silence. It reports every second, as the source does.
func TestLiveRecordAudio(t *testing.T) {
	udid := liveUDID(t)
	if !*update {
		t.Skip("records only with -update")
	}
	if url := os.Getenv("MASON_COREDEVICE_TONE_URL"); url != "" {
		devicectl(t, udid, "process", "launch", "--terminate-existing", "--payload-url", url, "com.apple.mobilesafari")
		time.Sleep(3 * time.Second)
	}
	svc := liveService(t, udid)
	defer svc.Close()
	rec := &recorder{xpcCaller: svc.ctrl}
	ctl := &controller{c: rec, udid: udid}
	udp, err := net.ListenUDP("udp6", &net.UDPAddr{IP: svc.Local})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	const ssrc = 0x4D41534F
	offer, _ := buildOffer("6F1C2E8A-3B4D-4E5F-8A9B-0C1D2E3F4A5C", ssrc, true)
	a, err := ctl.start(startRequest{Audio: true, Offer: offer, ClientSessionID: uuid.MustParse("0b5e7c6a-1d2f-4a3b-9c8d-7e6f5a4b3c2e"),
		ReceiverIP: svc.Local.String(), ReceiverPort: udp.LocalAddr().(*net.UDPAddr).Port, SenderIP: svc.Remote.String()})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = ctl.stop(ssrc) }()
	t.Logf("answer %+v", a)
	writeFixture(t, "start-audio.xpc", rec.last.Flags, rec.last.ID, rec.last.Body, udid)

	var recs []rtpRecord
	stats := receiverStats{clock: audioClock}
	t0 := time.Now()
	nextReport := t0.Add(time.Second)
	buf := make([]byte, 65536)
	for time.Since(t0) < recordSeconds*time.Second {
		if now := time.Now(); now.After(nextReport) {
			nextReport = nextReport.Add(time.Second)
			if _, err := udp.WriteToUDP(stats.report(ssrc, a.DeviceSSRC, now), a.Sender); err != nil {
				t.Logf("report: %v", err)
			}
		}
		_ = udp.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
		n, _, err := udp.ReadFromUDP(buf)
		if err != nil {
			continue
		}
		b := append([]byte(nil), buf[:n]...)
		if !isRTCP(b) {
			if p, err := parseRTP(b); err == nil {
				stats.packet(p.Seq, p.TS, time.Now())
			}
		}
		recs = append(recs, rtpRecord{At: time.Since(t0), Data: b})
	}
	writeRecording(t, "audio.rtp", recs)
}

// TestLiveSource records 10 s of the device's display stream and audio
// through a capture.Session and Recorder, while the screen changes, and
// checks the file with ffprobe.
func TestLiveSource(t *testing.T) {
	udid := liveUDID(t)
	dev := Open(udid)
	defer dev.Close()
	t0 := time.Now()
	res := dev.Wait(context.Background())
	t.Logf("Wait: %+v after %v", res, time.Since(t0).Round(time.Millisecond))
	if res.Err != nil || res.Found || res.Match != MatchCoreDevice {
		t.Fatalf("Wait: %+v", res)
	}
	disp := liveDisplay(t, udid)
	turned := disp.rotation
	t.Logf("the display is turned %d degrees; its panel is %dx%d", turned, disp.width, disp.height)
	rec, err := capture.NewRecorder(dev.Session(), t.TempDir(), capture.Options{FPS: 15, Audio: true})
	if err != nil {
		t.Fatal(err)
	}
	for i, app := range []string{"com.apple.mobilesafari", "com.apple.Preferences"} {
		time.Sleep(time.Duration(2+3*i) * time.Second)
		devicectl(t, udid, "process", "launch", "--terminate-existing", app)
	}
	time.Sleep(3 * time.Second)
	out := filepath.Join(t.TempDir(), "live.mp4")
	if dir := os.Getenv("MASON_COREDEVICE_KEEP"); dir != "" {
		out = filepath.Join(dir, "live-source.mp4")
	}
	if err := rec.Stop(out); err != nil {
		t.Fatal(err)
	}
	st, reason := dev.Session().State()
	t.Logf("session %v %q, last error %v", st, reason, dev.Session().LastError())
	p := probetest.Probe(t, out)
	v, ok := p.Find("h264")
	if !ok {
		t.Fatalf("no H.264 track: %+v", p)
	}
	t.Logf("%s: %dx%d, %d frames, %.2f s", out, v.Width, v.Height, v.FrameCount(), p.Duration())
	// The device's macroblock padding is cropped: the panel, to the even
	// pixel (1178x2556 on an iPhone 15, whose 1179x2556 it codes as
	// 1184x2576).
	if v.Width != disp.width&^1 || v.Height != disp.height&^1 || v.FrameCount() < 100 || p.Duration() < 8 {
		t.Fatalf("recording %+v %.2f s, want %dx%d", v, p.Duration(), disp.width&^1, disp.height&^1)
	}
	a, ok := p.Find("aac")
	if !ok || a.SampleRate != "48000" || a.Channels != 2 || a.FrameCount() == 0 {
		t.Fatalf("audio track %+v (%v)", a, ok)
	}
	t.Logf("audio: %s Hz, %d channels, %d frames", a.SampleRate, a.Channels, a.FrameCount())
	// The recording keeps the turn it started with; ffprobe reads it
	// counter-clockwise.
	rot, has := v.Rotation()
	t.Logf("display matrix rotation %v (%v)", rot, has)
	if has != (turned != 0) || math.Mod(rot+float64(turned)+720, 360) != 0 {
		t.Fatalf("display matrix rotation %v (%v), want %d clockwise", rot, has, turned)
	}
}

// liveDisplay reads the device's display turn and panel size on a
// connection of its own.
func liveDisplay(t *testing.T, udid string) displayState {
	t.Helper()
	svc := liveService(t, udid)
	defer svc.Close()
	c, err := svc.open(context.Background(), deviceInfoService)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	out, err := (&controller{c: c, udid: udid}).call(featureDisplayInfo, "", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	w, h := displayPanel(out, streamDisplayID)
	return displayState{rotation: displayRotation(out, streamDisplayID), width: w, height: h}
}
