package coredevice

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/xpc"
	"golang.org/x/net/http2"
)

// The opening sequence is the one Xcode sends: SETTINGS, a window update,
// then four steps on streams 1 and 3, with no wait for replies.
func TestOpeningSequence(t *testing.T) {
	client, server := tcpPair(t)
	got := make(chan []string, 1)
	go func() {
		preface := make([]byte, len(http2.ClientPreface))
		if _, err := io.ReadFull(server, preface); err != nil || string(preface) != http2.ClientPreface {
			got <- []string{"bad preface"}
			return
		}
		fr := http2.NewFramer(server, server)
		var seen []string
		for len(seen) < 7 {
			f, err := fr.ReadFrame()
			if err != nil {
				break
			}
			switch f := f.(type) {
			case *http2.SettingsFrame:
				v, _ := f.Value(http2.SettingInitialWindowSize)
				seen = append(seen, "settings "+itoa64(uint64(v)))
			case *http2.WindowUpdateFrame:
				seen = append(seen, "window "+itoa64(uint64(f.Increment)))
			case *http2.HeadersFrame:
				seen = append(seen, "headers "+itoa64(uint64(f.StreamID)))
			case *http2.DataFrame:
				flags := binary.LittleEndian.Uint32(f.Data()[4:])
				seen = append(seen, "data "+itoa64(uint64(f.StreamID))+" "+itoa64(uint64(flags)))
			}
		}
		got <- seen
	}()
	x, err := newXPCConn(client)
	if err != nil {
		t.Fatal(err)
	}
	defer x.Close()
	want := []string{
		"settings 16777216", "window 16711681",
		"headers 1", "data 1 1", "headers 3", "data 1 513", "data 3 4194305",
	}
	seen := <-got
	if strings.Join(seen, ", ") != strings.Join(want, ", ") {
		t.Fatalf("opening sequence\n got %v\nwant %v", seen, want)
	}
}

func itoa64(v uint64) string { return strconv.FormatUint(v, 10) }

func encoded(t *testing.T, flags uint32, id uint64, body map[string]any) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := xpc.EncodeMessage(&buf, xpc.Message{Flags: flags, Id: id, Body: body}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestTakeMessage(t *testing.T) {
	whole := encoded(t, flagAlwaysSet|flagData, 7, map[string]any{"a": "b"})
	empty := encoded(t, flagAlwaysSet, 0, nil)

	var b bytes.Buffer
	b.Write(whole[:10])
	if _, ok, err := takeMessage(&b); ok || err != nil {
		t.Fatalf("short header: %v %v", ok, err)
	}
	b.Write(whole[10:30])
	if _, ok, err := takeMessage(&b); ok || err != nil {
		t.Fatalf("short body: %v %v", ok, err)
	}
	b.Write(whole[30:])
	b.Write(empty)
	m, ok, err := takeMessage(&b)
	if !ok || err != nil || m.ID != 7 || m.Body["a"] != "b" {
		t.Fatalf("whole: %+v %v %v", m, ok, err)
	}
	m, ok, err = takeMessage(&b)
	if !ok || err != nil || m.Body != nil {
		t.Fatalf("empty: %+v %v %v", m, ok, err)
	}

	bad := append([]byte(nil), whole...)
	binary.LittleEndian.PutUint32(bad, 0xdeadbeef)
	if _, _, err := takeMessage(bytes.NewBuffer(bad)); err == nil || !strings.Contains(err.Error(), "magic") {
		t.Fatalf("magic: %v", err)
	}
	huge := append([]byte(nil), whole...)
	binary.LittleEndian.PutUint64(huge[8:], 1<<40)
	if _, _, err := takeMessage(bytes.NewBuffer(huge)); err == nil || !strings.Contains(err.Error(), "body of") {
		t.Fatalf("huge: %v", err)
	}
	garbled := append([]byte(nil), whole[:24]...)
	garbled = append(garbled, bytes.Repeat([]byte{0xff}, len(whole)-24)...)
	if _, _, err := takeMessage(bytes.NewBuffer(garbled)); err == nil {
		t.Fatal("garbled body decoded")
	}
}

func TestReadMessageTimeoutAndClose(t *testing.T) {
	client, server := tcpPair(t)
	dev := serveFake(t, server, nil, nil)
	x, err := newXPCConn(client)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := x.readMessage(20 * time.Millisecond); err == nil || !strings.Contains(err.Error(), "within") {
		t.Fatalf("timeout: %v", err)
	}
	_ = x.Close()
	_ = x.Close() // idempotent
	if _, err := x.readMessage(time.Second); !errors.Is(err, errClosed) {
		t.Fatalf("after close: %v", err)
	}
	if _, err := x.send(map[string]any{"a": 1}); err == nil {
		t.Fatal("send after close")
	}
	<-dev.done
}

func TestGoAwayEndsTheConnection(t *testing.T) {
	client, server := tcpPair(t)
	dev := serveFake(t, server, nil, nil)
	x, err := newXPCConn(client)
	if err != nil {
		t.Fatal(err)
	}
	defer x.Close()
	dev.goAway()
	if _, err := x.readMessage(time.Second); err == nil || !strings.Contains(err.Error(), "GOAWAY") {
		t.Fatalf("error %v", err)
	}
}

func TestBadMessageEndsTheConnection(t *testing.T) {
	client, server := tcpPair(t)
	go func() {
		preface := make([]byte, len(http2.ClientPreface))
		_, _ = io.ReadFull(server, preface)
		fr := http2.NewFramer(server, server)
		_ = fr.WriteSettings()
		_ = fr.WriteData(streamServerClient, false, bytes.Repeat([]byte{1}, 32))
		for {
			if _, err := fr.ReadFrame(); err != nil {
				return
			}
		}
	}()
	x, err := newXPCConn(client)
	if err != nil {
		t.Fatal(err)
	}
	defer x.Close()
	if _, err := x.readMessage(time.Second); err == nil || !strings.Contains(err.Error(), "magic") {
		t.Fatalf("error %v", err)
	}
}

func TestOpenFailsOnClosedConn(t *testing.T) {
	client, server := net.Pipe()
	_ = server.Close()
	if _, err := newXPCConn(client); err == nil || !strings.Contains(err.Error(), "preface") {
		t.Fatalf("error %v", err)
	}
}

func TestFailMapsEOF(t *testing.T) {
	x := &xpcConn{}
	x.fail(io.EOF)
	x.fail(errors.New("later"))
	if !errors.Is(x.closeErr(), errClosed) {
		t.Fatalf("error %v", x.closeErr())
	}
}
