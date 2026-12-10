package coredevice

import (
	"bytes"
	"context"
	"flag"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/xpc"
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
	for _, s := range []string{"serial", "ecid", "chipid", "macaddress", "wifiaddress", "bluetoothaddress", "ethernetaddress", "imei", "meid", "phonenumber", "devicename", "hostname"} {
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
	eps := remotedEndpoints(context.Background())
	t.Logf("service directory candidates %v (%v)", eps, time.Since(t0).Round(time.Millisecond))
	svc, err := dialService(context.Background(), &net.Dialer{}, func(context.Context) []netip.AddrPort { return eps }, udid)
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
		for _, ep := range remotedEndpoints(context.Background()) {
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
