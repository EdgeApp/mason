package coredevice

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/xpc"
	"golang.org/x/net/http2"
)

// flagReply is the flag a device sets on a reply.
const flagReply = 0x00020000

// fixture reads a recorded RemoteXPC message from testdata.
func fixture(t *testing.T, name string) xpcMessage {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	m, err := xpc.DecodeMessage(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return xpcMessage{Flags: m.Flags, ID: m.Id, Body: m.Body}
}

// tcpPair returns both ends of a loopback TCP connection.
func tcpPair(t *testing.T) (client, server net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	type res struct {
		c   net.Conn
		err error
	}
	ch := make(chan res, 1)
	go func() {
		c, err := ln.Accept()
		ch <- res{c, err}
	}()
	client, err = net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	r := <-ch
	if r.err != nil {
		t.Fatal(r.err)
	}
	t.Cleanup(func() {
		_ = client.Close()
		_ = r.c.Close()
	})
	return client, r.c
}

// fakeDevice is the device end of a RemoteXPC connection: it reads the
// opening sequence, sends greeting on stream 1 (as the service directory
// does), and answers each request with handle's messages on stream 3.
type fakeDevice struct {
	conn     net.Conn
	fr       *http2.Framer
	wmu      sync.Mutex
	greeting []xpcMessage
	handle   func(req xpcMessage) []xpcMessage

	mu   sync.Mutex
	reqs []xpcMessage
	done chan struct{}
}

func serveFake(t *testing.T, conn net.Conn, greeting []xpcMessage, handle func(xpcMessage) []xpcMessage) *fakeDevice {
	t.Helper()
	d := &fakeDevice{conn: conn, fr: http2.NewFramer(conn, conn), greeting: greeting, handle: handle, done: make(chan struct{})}
	d.fr.SetMaxReadFrameSize(1 << 24)
	go d.run()
	return d
}

func (d *fakeDevice) requests() []xpcMessage {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]xpcMessage(nil), d.reqs...)
}

func (d *fakeDevice) send(stream uint32, m xpcMessage) error {
	var buf bytes.Buffer
	if err := xpc.EncodeMessage(&buf, xpc.Message{Flags: m.Flags, Id: m.ID, Body: m.Body}); err != nil {
		return err
	}
	d.wmu.Lock()
	defer d.wmu.Unlock()
	return d.fr.WriteData(stream, false, buf.Bytes())
}

func (d *fakeDevice) run() {
	defer close(d.done)
	preface := make([]byte, len(http2.ClientPreface))
	if _, err := io.ReadFull(d.conn, preface); err != nil {
		return
	}
	d.wmu.Lock()
	_ = d.fr.WriteSettings()
	d.wmu.Unlock()
	greeted := false
	bufs := map[uint32]*bytes.Buffer{}
	for {
		f, err := d.fr.ReadFrame()
		if err != nil {
			return
		}
		df, ok := f.(*http2.DataFrame)
		if !ok {
			continue
		}
		b := bufs[df.StreamID]
		if b == nil {
			b = &bytes.Buffer{}
			bufs[df.StreamID] = b
		}
		b.Write(df.Data())
		for {
			m, ok, err := takeMessage(b)
			if err != nil || !ok {
				break
			}
			if !greeted && df.StreamID == streamClientServer {
				greeted = true
				for _, g := range d.greeting {
					_ = d.send(streamClientServer, g)
				}
			}
			if m.Body == nil || m.Flags&flagWantingReply == 0 {
				continue
			}
			d.mu.Lock()
			d.reqs = append(d.reqs, m)
			d.mu.Unlock()
			if d.handle == nil {
				continue
			}
			for _, r := range d.handle(m) {
				if r.ID == 0 {
					r.ID = m.ID
				}
				if r.Flags == 0 {
					r.Flags = flagAlwaysSet | flagData | flagReply
				}
				_ = d.send(streamServerClient, r)
			}
		}
	}
}

// goAway ends the connection the way a device does.
func (d *fakeDevice) goAway() {
	d.wmu.Lock()
	defer d.wmu.Unlock()
	_ = d.fr.WriteGoAway(0, http2.ErrCodeNo, nil)
}

// fakeDialer connects addresses to fake devices.
type fakeDialer struct {
	t     *testing.T
	mu    sync.Mutex
	hosts map[string]func(server net.Conn)
	dials []string
}

func (f *fakeDialer) on(addr string, serve func(server net.Conn)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.hosts == nil {
		f.hosts = map[string]func(net.Conn){}
	}
	f.hosts[addr] = serve
}

func (f *fakeDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	f.mu.Lock()
	serve := f.hosts[addr]
	f.dials = append(f.dials, addr)
	f.mu.Unlock()
	if serve == nil {
		return nil, errors.New("connection refused")
	}
	client, server := tcpPair(f.t)
	serve(server)
	return client, nil
}

// answerWith answers every request with body as its CoreDevice output.
func answerWith(body map[string]any) func(xpcMessage) []xpcMessage {
	return func(xpcMessage) []xpcMessage { return []xpcMessage{{Body: body}} }
}

// waitFor polls cond for up to a second.
// waitFor polls cond for up to 5 s: CI runs every package's tests at once
// under -race, and a replay that takes 0.1 s alone can take over a second.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}
