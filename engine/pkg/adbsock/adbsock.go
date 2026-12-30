// Package adbsock connects to a port or socket of an Android device
// through the adb server on this machine, speaking adb's host protocol
// ("smart sockets") itself: no adb process is started and no `adb forward`
// listener is made. A request is four hex digits of length and the text;
// the server answers OKAY, or FAIL with a message of its own length. After
// host:transport:<serial> and the target are both OKAY, the connection is
// the device's.
package adbsock

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

// handshakeTimeout bounds the connection to the server and both requests
// when the caller's context ends no sooner.
var handshakeTimeout = 10 * time.Second

// maxRequest is the longest request four hex digits can announce.
const maxRequest = 0xffff

// Refusal is the adb server's own FAIL: the device is not there or not
// authorized, or nothing serves the target.
type Refusal struct {
	// Request is what was refused.
	Request string
	Message string
}

func (r *Refusal) Error() string { return "adb: " + r.Request + ": " + r.Message }

// Server is the adb server's address, from the environment adb itself
// reads: ADB_SERVER_SOCKET (tcp:<host>:<port> or tcp:<port>), else
// ANDROID_ADB_SERVER_ADDRESS and ANDROID_ADB_SERVER_PORT, else
// 127.0.0.1:5037.
func Server() string {
	if spec, ok := strings.CutPrefix(os.Getenv("ADB_SERVER_SOCKET"), "tcp:"); ok {
		if validPort(spec) {
			return net.JoinHostPort("127.0.0.1", spec)
		}
		if host, port, err := net.SplitHostPort(spec); err == nil && host != "" && validPort(port) {
			return net.JoinHostPort(host, port)
		}
	}
	host, port := os.Getenv("ANDROID_ADB_SERVER_ADDRESS"), os.Getenv("ANDROID_ADB_SERVER_PORT")
	if host == "" {
		host = "127.0.0.1"
	}
	if !validPort(port) {
		port = "5037"
	}
	return net.JoinHostPort(host, port)
}

func validPort(v string) bool {
	n, err := strconv.Atoi(v)
	return err == nil && n > 0 && n <= 65535
}

// Dial connects to target ("tcp:<port>", "localabstract:<name>") on the
// device serial, through the adb server at server. ctx ends the handshake,
// which takes handshakeTimeout at most, and nothing after it.
func Dial(ctx context.Context, server, serial, target string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", server)
	if err != nil {
		return nil, fmt.Errorf("adb server: %w", err)
	}
	// The deadline ends every read and write of the handshake, and so does
	// ctx before it.
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Unix(1, 0)) })
	for _, req := range []string{"host:transport:" + serial, target} {
		if err = request(c, req); err != nil {
			break
		}
	}
	if !stop() && err == nil {
		// ctx ended as the last answer arrived: the deadline is set.
		err = ctx.Err()
	}
	if err != nil {
		_ = c.Close()
		var refused *Refusal
		if ctx.Err() != nil && !errors.As(err, &refused) {
			return nil, fmt.Errorf("adb: %s on %s was not answered: %w", target, serial, ctx.Err())
		}
		return nil, err
	}
	return c, nil
}

// request sends one request and reads its answer: nil for OKAY, a *Refusal
// for FAIL. It reads nothing past the answer.
func request(c io.ReadWriter, req string) error {
	if len(req) > maxRequest {
		return fmt.Errorf("adb: a request of %d bytes", len(req))
	}
	if _, err := fmt.Fprintf(c, "%04x%s", len(req), req); err != nil {
		return fmt.Errorf("adb: %s: %w", req, err)
	}
	status := make([]byte, 4)
	if _, err := io.ReadFull(c, status); err != nil {
		return fmt.Errorf("adb: %s: no answer: %w", req, err)
	}
	switch string(status) {
	case "OKAY":
		return nil
	case "FAIL":
		msg, err := message(c)
		if err != nil {
			return fmt.Errorf("adb: %s: a cut refusal: %w", req, err)
		}
		return &Refusal{Request: req, Message: msg}
	}
	return fmt.Errorf("adb: %s: answered %q, neither OKAY nor FAIL", req, status)
}

// message reads a message after its four hex digits of length.
func message(r io.Reader) (string, error) {
	size := make([]byte, 4)
	if _, err := io.ReadFull(r, size); err != nil {
		return "", err
	}
	n, err := strconv.ParseUint(string(size), 16, 16)
	if err != nil {
		return "", err
	}
	msg := make([]byte, n)
	if _, err := io.ReadFull(r, msg); err != nil {
		return "", err
	}
	return string(msg), nil
}
