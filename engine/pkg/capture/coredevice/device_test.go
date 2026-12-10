package coredevice

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

// countedLink is f's link, counting its closes.
func countedLink(f *fakeDisplay, closes *atomic.Int32) *link {
	l := f.link()
	l.close = func() { closes.Add(1) }
	return l
}

func unavailable(t *testing.T, r capture.StartResult, want string) {
	t.Helper()
	var u *capture.Unavailable
	if !errors.As(r.Err, &u) || u.Reason != capture.ReasonNoCaptureDevice || !strings.HasPrefix(u.Message, "CoreDevice: ") || !strings.Contains(u.Message, want) {
		t.Fatalf("result %+v", r)
	}
	if r.Match != "" || r.At.IsZero() {
		t.Fatalf("result %+v", r)
	}
}

func TestWaitReady(t *testing.T) {
	f := newFakeDisplay(t)
	var closes atomic.Int32
	dials := 0
	d := open(fakeUDID, func(context.Context) (*link, error) { dials++; return countedLink(f, &closes), nil })
	r := d.Wait(context.Background())
	if r.Err != nil || r.Match != MatchCoreDevice || r.Found || r.At.IsZero() {
		t.Fatalf("result %+v", r)
	}
	// A second Wait replaces the held connection.
	if r := d.Wait(context.Background()); r.Err != nil {
		t.Fatal(r.Err)
	}
	if dials != 2 || closes.Load() != 1 {
		t.Fatalf("dials %d closes %d", dials, closes.Load())
	}
	// The first run takes it, once.
	if d.take() == nil || d.take() != nil {
		t.Fatal("take")
	}
	if d.Session() == nil {
		t.Fatal("no session")
	}
	d.Close()
	d.Close()
	if closes.Load() != 1 {
		t.Fatalf("closes %d", closes.Load())
	}
}

func TestCloseClosesHeldLink(t *testing.T) {
	f := newFakeDisplay(t)
	var closes atomic.Int32
	d := open(fakeUDID, func(context.Context) (*link, error) { return countedLink(f, &closes), nil })
	if r := d.Wait(context.Background()); r.Err != nil {
		t.Fatal(r.Err)
	}
	d.Close()
	if closes.Load() != 1 {
		t.Fatalf("closes %d", closes.Load())
	}
	// Wait after Close does not hold a connection.
	unavailable(t, d.Wait(context.Background()), "closed")
	if closes.Load() != 2 {
		t.Fatalf("closes %d", closes.Load())
	}
}

func TestWaitNotMirrored(t *testing.T) {
	f := newFakeDisplay(t)
	f.support = supportInfo{Description: "virtual displays only"}
	var closes atomic.Int32
	d := open(fakeUDID, func(context.Context) (*link, error) { return countedLink(f, &closes), nil })
	defer d.Close()
	unavailable(t, d.Wait(context.Background()), "does not offer the primary display's stream (virtual displays only)")
	if closes.Load() != 1 {
		t.Fatalf("closes %d", closes.Load())
	}
}

func TestWaitDialFails(t *testing.T) {
	d := open(fakeUDID, func(context.Context) (*link, error) {
		return nil, errors.New("no CoreDevice tunnel to " + fakeUDID)
	})
	defer d.Close()
	unavailable(t, d.Wait(context.Background()), "no CoreDevice tunnel")
}

func TestWaitTimeout(t *testing.T) {
	old := waitTimeout
	waitTimeout = 30 * time.Millisecond
	defer func() { waitTimeout = old }()
	f := newFakeDisplay(t)
	var closes atomic.Int32
	release := make(chan struct{})
	d := open(fakeUDID, func(context.Context) (*link, error) {
		<-release // ignores ctx, as a stuck dial would
		return countedLink(f, &closes), nil
	})
	defer d.Close()
	unavailable(t, d.Wait(context.Background()), "no answer from the device's display service within 30ms")
	// The connection that arrives late is closed, not held.
	close(release)
	waitFor(t, "the late link's close", func() bool { return closes.Load() == 1 })
	if d.take() != nil {
		t.Fatal("held a late link")
	}
}

func TestOpen(t *testing.T) {
	d := Open(fakeUDID)
	if d.Session() == nil {
		t.Fatal("no session")
	}
	d.Close()
}

// dialDevice brings the tunnel up through devicectl when remoted has none,
// then tries again.
func TestDialDeviceBringsUpTunnel(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, "49282"))
	d.on("["+tunnelA+"]:49282", func(c net.Conn) {
		serveFake(t, c, nil, answerWith(fixture(t, "support-info.xpc").Body))
	})
	up := false
	stub(t, &bringUpTunnel, func(_ context.Context, udid string) error {
		if udid != fakeUDID {
			t.Errorf("udid %s", udid)
		}
		up = true
		return nil
	})
	stub(t, &listEndpoints, func(context.Context) []netip.AddrPort {
		if !up {
			return nil
		}
		return []netip.AddrPort{netip.MustParseAddrPort("[" + tunnelA + "]:54527")}
	})
	l, err := dialDevice(context.Background(), d, fakeUDID)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	info, err := l.ctl.supportInfo()
	if err != nil || !info.Mirrored() || !up {
		t.Fatalf("support info %+v %v", info, err)
	}
}

func TestDialDeviceTunnelStaysDown(t *testing.T) {
	stub(t, &listEndpoints, func(context.Context) []netip.AddrPort { return nil })
	stub(t, &bringUpTunnel, func(context.Context, string) error { return errors.New("devicectl: exit status 1: no device") })
	_, err := dialDevice(context.Background(), &fakeDialer{t: t}, fakeUDID)
	if !errors.Is(err, errNoTunnel) || !strings.Contains(err.Error(), "no device") {
		t.Fatalf("error %v", err)
	}
}

// Any other failure is the device's answer: no devicectl.
func TestDialDeviceOtherError(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, ""))
	stub(t, &listEndpoints, func(context.Context) []netip.AddrPort {
		return []netip.AddrPort{netip.MustParseAddrPort("[" + tunnelA + "]:54527")}
	})
	stub(t, &bringUpTunnel, func(context.Context, string) error { t.Error("devicectl ran"); return nil })
	if _, err := dialDevice(context.Background(), d, fakeUDID); err == nil || errors.Is(err, errNoTunnel) {
		t.Fatalf("error %v", err)
	}
}

func TestBringUpTunnelWithoutXcrun(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	if err := bringUpTunnel(context.Background(), fakeUDID); err == nil || !strings.HasPrefix(err.Error(), "devicectl: ") {
		t.Fatalf("error %v", err)
	}
}

func stub[T any](t *testing.T, v *T, x T) {
	old := *v
	*v = x
	t.Cleanup(func() { *v = old })
}

// The Session runs the display stream for its subscribers: the first one
// starts it on Wait's connection, and the last one leaving keeps it for the
// Session's linger rather than stopping it at once.
func TestSessionRunsTheStream(t *testing.T) {
	f := newFakeDisplay(t)
	var closes atomic.Int32
	dials := atomic.Int32{}
	d := open(fakeUDID, func(context.Context) (*link, error) { dials.Add(1); return countedLink(f, &closes), nil })
	if r := d.Wait(context.Background()); r.Err != nil {
		t.Fatal(r.Err)
	}
	if s, _ := f.counts(); s != 0 {
		t.Fatal("Wait started the stream")
	}
	sub, err := d.Session().Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	waitStart(t, f)
	sub.Close()
	time.Sleep(50 * time.Millisecond)
	if st, _ := d.Session().State(); st == capture.StateIdle {
		t.Fatal("stopped at once")
	}
	if _, stops := f.counts(); stops != 0 || dials.Load() != 1 {
		t.Fatalf("stops %d dials %d", stops, dials.Load())
	}
	d.Close()
	waitFor(t, "the stop", func() bool { _, stops := f.counts(); return stops == 1 })
	waitFor(t, "the link's close", func() bool { return closes.Load() == 1 })
}
