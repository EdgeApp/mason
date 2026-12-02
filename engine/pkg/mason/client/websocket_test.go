package client

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// echoWS upgrades and echoes every binary frame, recording the headers.
func echoWS(t *testing.T, got *http.Header) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		*got = r.Header.Clone()
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Errorf("accept: %v", err)
			return
		}
		defer c.CloseNow()
		for {
			typ, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			if err := c.Write(r.Context(), typ, data); err != nil {
				return
			}
		}
	}
}

func TestDialWebSocketPinnedBytesBothWays(t *testing.T) {
	var got http.Header
	s, pin, _ := tlsServer(t, echoWS(t, &got))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := DialWebSocket(ctx, s.URL, pin, "mason_v1_k.s", "2.0.0", "/api/v2/ssh/tm-1")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte("SSH-2.0-x\r\n")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 64)
	n, err := io.ReadAtLeast(conn, buf, len("SSH-2.0-x\r\n"))
	if err != nil || string(buf[:n]) != "SSH-2.0-x\r\n" {
		t.Fatalf("echo %q %v", buf[:n], err)
	}
	want := map[string]string{
		"Authorization":       "Bearer mason_v1_k.s",
		"X-Mason-Cli-Version": "2.0.0",
		"User-Agent":          fmt.Sprintf("mason-cli/2.0.0 (%s/%s)", runtime.GOOS, runtime.GOARCH),
		"Upgrade":             "websocket",
	}
	for k, v := range want {
		if got.Get(k) != v {
			t.Errorf("%s = %q, want %q", k, got.Get(k), v)
		}
	}
	// No key, no Authorization.
	conn2, err := DialWebSocket(ctx, s.URL, pin, "", "2.0.0", "/api/v2/ssh/tm-1")
	if err != nil {
		t.Fatal(err)
	}
	conn2.Close()
	if got.Get("Authorization") != "" {
		t.Errorf("Authorization without a key: %q", got.Get("Authorization"))
	}
}

func TestDialWebSocketRefusals(t *testing.T) {
	s, pin, _ := tlsServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/busy":
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(503)
			fmt.Fprint(w, "This Mason host is waiting for its master.\nmore\n")
		case "/empty":
			w.WriteHeader(403)
		default:
			// Not an upgrade at all: a 200 with a body.
			fmt.Fprint(w, "  hello  ")
		}
	})
	ctx := context.Background()
	for path, want := range map[string]UpgradeRefused{
		"/busy":  {503, "This Mason host is waiting for its master."},
		"/empty": {403, ""},
		"/plain": {200, "hello"},
	} {
		_, err := DialWebSocket(ctx, s.URL, pin, "k", "2.0.0", path)
		var refused *UpgradeRefused
		if !errors.As(err, &refused) || *refused != want {
			t.Errorf("%s: %v", path, err)
		}
	}
	if got := (&UpgradeRefused{503, "busy"}).Error(); got != "503 busy" {
		t.Errorf("Error = %q", got)
	}
	if got := (&UpgradeRefused{Status: 401}).Error(); got != "401" {
		t.Errorf("Error = %q", got)
	}
}

func TestDialWebSocketTrust(t *testing.T) {
	var got http.Header
	s, _, n := tlsServer(t, echoWS(t, &got))
	ctx := context.Background()
	wrong := "sha256//" + strings.Repeat("A", 43) + "="
	if _, err := DialWebSocket(ctx, s.URL, wrong, "k", "2.0.0", "/x"); err == nil || !errors.Is(err, errPin) || !strings.HasPrefix(err.Error(), s.URL+": ") {
		t.Errorf("wrong pin: %v", err)
	}
	if n.Load() != 0 {
		t.Errorf("the wrong pin's request reached the server")
	}
	// No pin: system trust, which the test certificate fails.
	if _, err := DialWebSocket(ctx, s.URL, "", "k", "2.0.0", "/x"); err == nil || !strings.HasPrefix(err.Error(), "cannot reach "+s.URL) {
		t.Errorf("system trust: %v", err)
	}
	if _, err := DialWebSocket(ctx, s.URL, "x", "k", "2.0.0", "/x"); err == nil {
		t.Error("a malformed pin")
	}
	if _, err := DialWebSocket(ctx, "ftp://x", "", "k", "2.0.0", "/x"); err == nil {
		t.Error("not an origin")
	}
}
