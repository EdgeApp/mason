package coredevice

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	otherUDID = "00008120-0000000000000002"
	dirA      = "[" + tunnelA + "]:54527"
	dirB      = "[" + tunnelB + "]:61279"
	hub       = "com.apple.instruments.dtservicehub"
)

// twoDevices serves fakeUDID at tunnelA and otherUDID at tunnelB, each
// with a dtservicehub on port 50001 that echoes.
func twoDevices(t *testing.T) *fakeDialer {
	d := &fakeDialer{t: t}
	for ep, udid := range map[string]string{dirA: fakeUDID, dirB: otherUDID} {
		hs := handshakeFor(t, udid, "49282")
		hs.Body["Services"].(map[string]any)[hub] = map[string]any{"Port": "50001"}
		serveDirectory(t, d, ep, hs)
		d.on("["+netip.MustParseAddrPort(ep).Addr().String()+"]:50001", func(c net.Conn) { go func() { _, _ = io.Copy(c, c) }() })
	}
	stub(t, &listEndpoints, endpoints(dirB, dirA))
	stub(t, &bringUpTunnel, func(context.Context, string) error { return errors.New("no such device") })
	return d
}

func mustDial(t *testing.T, d dialer, udid string) net.Conn {
	t.Helper()
	c, err := dialNamed(context.Background(), d, udid, hub, true)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// A dial never reads the directory of a device that this process is
// connected to, whichever device it is for.
func TestDialNamed_BesideAnOpenConnection(t *testing.T) {
	d := twoDevices(t)
	b := mustDial(t, d, otherUDID)
	defer b.Close()
	if _, err := b.Write([]byte("hi")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(b, make([]byte, 2)); err != nil {
		t.Fatal(err)
	}
	a := mustDial(t, d, fakeUDID)
	defer a.Close()
	// A device that is not there, asked for twice.
	for range 2 {
		if _, err := dialNamed(context.Background(), d, "GONE", hub, true); !errors.Is(err, errNoTunnel) || !strings.Contains(err.Error(), "no such device") || !strings.Contains(err.Error(), "is device") {
			t.Fatalf("gone: %v", err)
		}
	}
	// B's service starts refusing: no handshake beside the open connection,
	// however often, and none for a dial that connects again.
	d.on("["+tunnelB+"]:50001", nil)
	for range 5 {
		if _, err := dialNamed(context.Background(), d, otherUDID, hub, true); err == nil {
			t.Fatal("dialed a refusing service")
		}
	}
	_ = b.Close()
	if _, err := dialNamed(context.Background(), d, otherUDID, hub, false); err == nil {
		t.Fatal("dialed a refusing service")
	}
	if d.dialsTo(dirA) != 1 || d.dialsTo(dirB) != 1 {
		t.Errorf("handshakes: A %d, B %d", d.dialsTo(dirA), d.dialsTo(dirB))
	}
	// With nothing open, a first dial finds the port the service moved to.
	hs := handshakeFor(t, otherUDID, "49282")
	hs.Body["Services"].(map[string]any)[hub] = map[string]any{"Port": "50002"}
	serveDirectory(t, d, dirB, hs)
	d.on("["+tunnelB+"]:50002", func(net.Conn) {})
	for range 2 {
		mustDial(t, d, otherUDID).Close()
	}
	if d.dialsTo(dirB) != 2 {
		t.Errorf("%d handshakes with B", d.dialsTo(dirB))
	}
}

func TestDialNamed_FirstDialsAtOnce(t *testing.T) {
	d := twoDevices(t)
	var wg sync.WaitGroup
	for range 4 {
		for _, udid := range []string{fakeUDID, otherUDID} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				c, err := dialNamed(context.Background(), d, udid, hub, true)
				if err != nil {
					t.Error(err)
					return
				}
				defer c.Close()
			}()
		}
	}
	wg.Wait()
	if d.dialsTo(dirA) != 1 || d.dialsTo(dirB) != 1 {
		t.Errorf("handshakes: A %d, B %d", d.dialsTo(dirA), d.dialsTo(dirB))
	}
	if n := len(tunnelsOf(d).open); n != 0 {
		t.Errorf("%d addresses still count as open", n)
	}
}

// The display path reads a directory again when its port refuses, but not
// while another connection to the device is open.
func TestDialService_ReadsAgainOnlyWhenNothingIsOpen(t *testing.T) {
	d := twoDevices(t)
	c := mustDial(t, d, fakeUDID)
	if _, err := dialService(context.Background(), d, listEndpoints, fakeUDID); err == nil || !strings.Contains(err.Error(), "while a connection to it is open") {
		t.Fatalf("%v", err)
	}
	// The known directory still serves the others.
	mustDial(t, d, fakeUDID).Close()
	c.Close()
	c.Close() // counted once
	if _, err := dialService(context.Background(), d, listEndpoints, fakeUDID); err == nil {
		t.Fatal("no display service, yet it connected")
	}
	if n := d.dialsTo(dirA); n != 2 {
		t.Errorf("%d handshakes", n)
	}
}

// The developer disk image, mounted after the first look, brings services.
func TestDialNamed_ServiceAppears(t *testing.T) {
	d := twoDevices(t)
	bare := handshakeFor(t, fakeUDID, "49282")
	delete(bare.Body["Services"].(map[string]any), hub)
	serveDirectory(t, d, dirA, bare)
	for range 2 {
		if _, err := dialNamed(context.Background(), d, fakeUDID, hub, true); err == nil || !strings.Contains(err.Error(), "Developer Mode") {
			t.Fatalf("%v", err)
		}
	}
	hs := handshakeFor(t, fakeUDID, "49282")
	hs.Body["Services"].(map[string]any)[hub] = map[string]any{"Port": "50001"}
	serveDirectory(t, d, dirA, hs)
	mustDial(t, d, fakeUDID).Close()
}

// With no tunnel at the first dial, devicectl brings it up once.
func TestDialNamed_BringsUpTheTunnel(t *testing.T) {
	d := twoDevices(t)
	up := 0
	stub(t, &listEndpoints, func(context.Context) ([]netip.AddrPort, error) {
		if up == 0 {
			return nil, nil
		}
		return []netip.AddrPort{netip.MustParseAddrPort(dirA)}, nil
	})
	stub(t, &bringUpTunnel, func(context.Context, string) error { up++; return nil })
	if _, err := dialNamed(context.Background(), d, fakeUDID, hub, false); !errors.Is(err, errNoTunnel) || up != 0 {
		t.Fatalf("a dial that may not bring it up: %v", err)
	}
	mustDial(t, d, fakeUDID).Close()
	mustDial(t, d, fakeUDID).Close()
	if up != 1 {
		t.Errorf("brought up %d times", up)
	}
}

// A dial that waits for another's reading ends with its context.
func TestDirectoryOf_WaitEndsWithTheContext(t *testing.T) {
	d := twoDevices(t)
	tn := tunnelsOf(d)
	tn.reading <- struct{}{}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := dialNamed(ctx, d, fakeUDID, hub, true); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("%v", err)
	}
	<-tn.reading
	c := mustDial(t, d, fakeUDID)
	defer c.Close()
	// A known device does not wait for a reading.
	tn.reading <- struct{}{}
	mustDial(t, d, fakeUDID).Close()
	<-tn.reading
}

// A listing that failed, or that came back empty by mistake, loses nothing
// that is known of a device with an open connection.
func TestDialNamed_ListingFails(t *testing.T) {
	d := twoDevices(t)
	a := mustDial(t, d, fakeUDID)
	defer a.Close()
	mustDial(t, d, otherUDID).Close()
	stub(t, &listEndpoints, func(context.Context) ([]netip.AddrPort, error) { return nil, errors.New("nettop: signal: killed") })
	mustDial(t, d, fakeUDID).Close()
	mustDial(t, d, otherUDID).Close()
	if _, err := dialNamed(context.Background(), d, "GONE", hub, true); !errors.Is(err, errNoTunnel) || !strings.Contains(err.Error(), "nettop") {
		t.Fatalf("%v", err)
	}
	stub(t, &listEndpoints, endpoints())
	if _, err := dialNamed(context.Background(), d, fakeUDID, hub, true); !errors.Is(err, errNoTunnel) {
		t.Fatalf("%v", err)
	}
	stub(t, &listEndpoints, endpoints(dirB, dirA))
	mustDial(t, d, fakeUDID).Close()
	if d.dialsTo(dirA) != 1 || d.dialsTo(dirB) != 1 {
		t.Errorf("handshakes: A %d, B %d", d.dialsTo(dirA), d.dialsTo(dirB))
	}
}
