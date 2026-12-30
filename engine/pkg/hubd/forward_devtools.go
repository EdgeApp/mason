package hubd

// forward_devtools.go (Mason's engine): the devtools target of a forward
// toward a browser. The browser has no debugging port: its driver serves a
// DevTools endpoint over the connection it drives the browser by, and each
// inner stream of the forward is one HTTP/1.1 connection to it.

import (
	"errors"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// errNoDevTools is a node or driver without a DevTools endpoint.
var errNoDevTools = errors.New("this node serves no DevTools")

// devToolsForbidden refuses r a devtools forward unless its caller may run
// a shell on the node: a page's DevTools session is not filtered, and
// reaches the node's files (hub.md, "Browser devices"). Other kinds of
// target need the lease alone.
func devToolsForbidden(r *http.Request, kind string) *daemon.Error {
	if c := daemon.CallerFrom(r.Context()); kind != daemon.ForwardTargetDevTools || !c.Remote || c.AllowShell {
		return nil
	}
	return daemon.Forbidden("a devtools forward needs %s", daemon.PermTestDevicesShell).
		WithDetails("permission", daemon.PermTestDevicesShell)
}

// devToolsOf is the DevTools endpoint of the browser open on device now.
func (s *Server) devToolsOf(device string) (http.Handler, error) {
	if s.devtools == nil {
		return nil, errNoDevTools
	}
	return s.devtools(device)
}

// openDevTools serves each request with the DevTools of the browser open on
// device then: a client may keep one connection through a detach and the next
// attach.
func (s *Server) openDevTools(device string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h, err := s.devToolsOf(device)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		h.ServeHTTP(w, r)
	})
}

// The waits of a devtools connection that carries no request: for its
// first request's header, and between requests. A WebSocket has none.
const (
	devToolsHeaderWait = 30 * time.Second
	devToolsIdle       = 2 * time.Minute
)

// serveDevTools serves h on st, one HTTP/1.1 connection, until it closes,
// a WebSocket h made of it included.
func serveDevTools(st net.Conn, h http.Handler) {
	c := &servedConn{Conn: st, closed: make(chan struct{})}
	srv := &http.Server{Handler: h, ReadHeaderTimeout: devToolsHeaderWait, IdleTimeout: devToolsIdle,
		ErrorLog: log.New(warnWriter{}, "", 0)}
	_ = srv.Serve(&oneConn{conn: c, closed: c.closed})
}

// servedConn is an inner stream as a server's connection. Closing a yamux
// stream only half-closes it and wakes no Read: the deadline does.
type servedConn struct {
	net.Conn
	once   sync.Once
	closed chan struct{}
}

func (c *servedConn) Close() error {
	err := net.ErrClosed
	c.once.Do(func() {
		err = c.Conn.Close()
		_ = c.SetDeadline(time.Now())
		close(c.closed)
	})
	return err
}

// oneConn is a listener that accepts one connection, and ends once that
// connection has closed.
type oneConn struct {
	conn   net.Conn
	closed <-chan struct{}
}

func (l *oneConn) Accept() (net.Conn, error) {
	if c := l.conn; c != nil {
		l.conn = nil
		return c, nil
	}
	<-l.closed
	return nil, net.ErrClosed
}

func (l *oneConn) Close() error   { return nil }
func (l *oneConn) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }

// warnWriter puts an http.Server's own log lines in the engine's log.
type warnWriter struct{}

func (warnWriter) Write(p []byte) (int, error) {
	logger.Warn("devtools forward: %s", strings.TrimSpace(string(p)))
	return len(p), nil
}
