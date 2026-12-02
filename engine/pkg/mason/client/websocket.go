package client

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/httporigin"
	"github.com/devicelab-dev/maestro-runner/pkg/tlspin"
)

// UpgradeRefused is a WebSocket upgrade the node answered with another
// status than 101: the status and the first line of its body.
type UpgradeRefused struct {
	Status int
	Body   string
}

func (e *UpgradeRefused) Error() string {
	if e.Body == "" {
		return fmt.Sprintf("%d", e.Status)
	}
	return fmt.Sprintf("%d %s", e.Status, e.Body)
}

// DialWebSocket opens a WebSocket to path on origin, trusted as New trusts
// it (the pin, else system trust), with the key's bearer, the CLI's version
// and its User-Agent, and answers it as a net.Conn of binary frames. ctx
// bounds the handshake only. A refused upgrade is an *UpgradeRefused; a
// connection or pin failure names the origin.
func DialWebSocket(ctx context.Context, origin, pin, key, version, path string) (net.Conn, error) {
	c, err := New(origin, pin, key, version)
	if err != nil {
		return nil, err
	}
	header := http.Header{}
	if key != "" {
		header.Set("Authorization", "Bearer "+key)
	}
	header.Set(VersionHeader, version)
	header.Set("User-Agent", c.UserAgent())
	hc := &http.Client{Transport: c.http.Transport, CheckRedirect: httporigin.SameOnly(c.origin)}
	ws, res, err := websocket.Dial(ctx, c.origin+path, &websocket.DialOptions{HTTPClient: hc, HTTPHeader: header})
	if err != nil {
		if res != nil && res.StatusCode != http.StatusSwitchingProtocols {
			var body []byte
			if res.Body != nil {
				body, _ = io.ReadAll(res.Body)
			}
			line, _, _ := strings.Cut(string(body), "\n")
			return nil, &UpgradeRefused{Status: res.StatusCode, Body: strings.TrimSpace(line)}
		}
		if errors.Is(err, tlspin.ErrMismatch) {
			return nil, fmt.Errorf("%s: %w", c.origin, tlspin.ErrMismatch)
		}
		return nil, fmt.Errorf("cannot reach %s: %w", c.origin, err)
	}
	return websocket.NetConn(context.Background(), ws, websocket.MessageBinary), nil
}
