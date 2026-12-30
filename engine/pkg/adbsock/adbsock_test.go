package adbsock

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// server is an adb server that answers each connection's requests in turn
// with answers, then echoes; it sends the requests it read to got. An
// answer of "" is silence.
func server(t *testing.T, answers ...string) (addr string, got chan string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	got = make(chan string, 16)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				for _, a := range answers {
					var n int
					size := make([]byte, 4)
					if _, err := io.ReadFull(c, size); err != nil {
						return
					}
					if _, err := fmt.Sscanf(string(size), "%04x", &n); err != nil {
						return
					}
					req := make([]byte, n)
					if _, err := io.ReadFull(c, req); err != nil {
						return
					}
					got <- string(req)
					if a == "" {
						_, _ = io.Copy(io.Discard, c)
						return
					}
					_, _ = io.WriteString(c, a)
					if !strings.HasPrefix(a, "OKAY") {
						return
					}
				}
				_, _ = io.Copy(c, c)
			}()
		}
	}()
	return ln.Addr().String(), got
}

// Both requests are framed, and once both are OKAY the connection is the
// device's, from its first byte and past the handshake's context.
func TestDial(t *testing.T) {
	addr, got := server(t, "OKAY", "OKAYhello")
	ctx, cancel := context.WithCancel(t.Context())
	c, err := Dial(ctx, addr, "SERIAL-1", "localabstract:chrome_devtools_remote")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	cancel()
	if a, b := <-got, <-got; a != "host:transport:SERIAL-1" || b != "localabstract:chrome_devtools_remote" {
		t.Fatalf("asked %q, %q", a, b)
	}
	if _, err := io.WriteString(c, " there"); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, len("hello there"))
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "hello there" {
		t.Fatalf("%q %v", buf, err)
	}
}

// A FAIL at either request is the server's message.
func TestDial_Refused(t *testing.T) {
	for name, c := range map[string]struct {
		answers       []string
		request, says string
	}{
		"the device": {[]string{"FAIL0010device not found"}, "host:transport:S", "device not found"},
		"the target": {[]string{"OKAY", "FAIL0006closed"}, "tcp:9000", "closed"},
	} {
		addr, _ := server(t, c.answers...)
		_, err := Dial(t.Context(), addr, "S", "tcp:9000")
		var r *Refusal
		if !errors.As(err, &r) || r.Request != c.request || r.Message != c.says || err.Error() != "adb: "+c.request+": "+c.says {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// A short, garbled or silent answer is an error by the deadline.
func TestDial_BadAnswers(t *testing.T) {
	prev := handshakeTimeout
	handshakeTimeout = 300 * time.Millisecond
	t.Cleanup(func() { handshakeTimeout = prev })
	for name, answers := range map[string][]string{
		"short":             {"OK"},
		"garbled":           {"WHAT"},
		"a cut refusal":     {"FAIL0010dev"},
		"a cut length":      {"FAIL00"},
		"a garbled length":  {"FAILzzzzdevice"},
		"silent":            {""},
		"silent at the 2nd": {"OKAY", ""},
	} {
		addr, _ := server(t, answers...)
		begun := time.Now()
		c, err := Dial(t.Context(), addr, "S", "tcp:1")
		if c != nil || err == nil || time.Since(begun) > 5*time.Second {
			t.Errorf("%s: %v %v after %v", name, c, err, time.Since(begun))
		}
		if strings.HasPrefix(name, "silent") && !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The caller's leaving ends it sooner.
	handshakeTimeout = time.Minute
	addr, got := server(t, "")
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-got; cancel() }()
	if _, err := Dial(ctx, addr, "S", "tcp:1"); !errors.Is(err, context.Canceled) {
		t.Errorf("a caller that left: %v", err)
	}
	if _, err := Dial(t.Context(), addr, strings.Repeat("s", maxRequest), "tcp:1"); err == nil || !strings.Contains(err.Error(), "a request of") {
		t.Errorf("a request too long: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_ = ln.Close()
	if _, err := Dial(t.Context(), ln.Addr().String(), "S", "tcp:1"); err == nil || !strings.Contains(err.Error(), "adb server") {
		t.Errorf("no server: %v", err)
	}
}

func TestServer(t *testing.T) {
	for _, c := range []struct{ socket, host, port, want string }{
		{"", "", "", "127.0.0.1:5037"},
		{"tcp:adb.example:6000", "ignored", "1", "adb.example:6000"},
		{"tcp:[::1]:6000", "", "", "[::1]:6000"},
		{"tcp:6001", "", "", "127.0.0.1:6001"},
		{"", "adb.example", "", "adb.example:5037"},
		{"", "", "6002", "127.0.0.1:6002"},
		{"", "adb.example", "6002", "adb.example:6002"},
		{"localfilesystem:/tmp/adb", "", "6002", "127.0.0.1:6002"},
		{"tcp:host:nope", "", "nope", "127.0.0.1:5037"},
	} {
		t.Setenv("ADB_SERVER_SOCKET", c.socket)
		t.Setenv("ANDROID_ADB_SERVER_ADDRESS", c.host)
		t.Setenv("ANDROID_ADB_SERVER_PORT", c.port)
		if got := Server(); got != c.want {
			t.Errorf("%+v: %s", c, got)
		}
	}
}
