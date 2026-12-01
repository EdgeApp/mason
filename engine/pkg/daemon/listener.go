package daemon

// listener.go: what each listener of a daemon is, and the front socket's
// principal check.
//
// A daemon serves its unix socket (local, full power), optionally a TCP
// listener (maestro-d serve --http, maestro-d-hub), and, in Mason's engine,
// a second unix socket, the front socket: every request on it is remote,
// and names its caller in a signed X-Mason-Principal header that masond
// adds. The header's format and its verification are the engine's
// (pkg/masonengine); the daemon only calls the verifier it was given.

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type listenerKind int

const (
	listenUnix  listenerKind = iota // the owner-only socket: local, full power
	listenFront                     // Mason's front socket: remote, caller named by X-Mason-Principal
	listenTCP                       // a TCP listener (maestro-d serve --http, maestro-d-hub)
)

func (k listenerKind) tcp() bool { return k == listenTCP }

// HeaderPrincipal names the caller of a request on the front socket. It is
// read only there; the unix socket and TCP strip it.
const HeaderPrincipal = "X-Mason-Principal"

// Principal is the verified caller of a front-socket request.
type Principal struct {
	// Sub is "account:<id>" or "key:<id>".
	Sub string `json:"sub"`
	// Role is tester, developer, manager or admin.
	Role string `json:"role"`
	// Perms are the caller's test-device permissions (PermTestDevices*),
	// in Mason's order: what its role, its key's permission list and its
	// creator's role all allow. Never nil once verified.
	Perms []string `json:"perms"`
	// Node is the node the principal was signed for.
	Node string `json:"node"`
	// IssuedAt and Expires are Unix seconds.
	IssuedAt int64 `json:"iat"`
	Expires  int64 `json:"exp"`
}

// The test-device permissions a principal may carry. Only shell and
// manage change what the engine does: read and lease are masond's gate.
const (
	PermTestDevicesRead   = "testDevices.read"
	PermTestDevicesLease  = "testDevices.lease"
	PermTestDevicesManage = "testDevices.manage"
	PermTestDevicesCloud  = "testDevices.cloud"
	PermTestDevicesShell  = "testDevices.shell"
)

// TestDevicePerms are the names a principal's perms may hold, in Mason's
// order.
var TestDevicePerms = []string{PermTestDevicesRead, PermTestDevicesLease, PermTestDevicesManage, PermTestDevicesCloud, PermTestDevicesShell}

// Has reports whether the principal holds the permission name.
func (p *Principal) Has(name string) bool { return p != nil && slices.Contains(p.Perms, name) }

// PrincipalHolder reports whether a lease's holder names a principal
// (account:<id> or key:<id>), as a front-socket caller's leases do.
func PrincipalHolder(holder string) bool {
	return strings.HasPrefix(holder, "account:") || strings.HasPrefix(holder, "key:")
}

// PrincipalVerifier checks a front-socket request's X-Mason-Principal
// header against the principal key and this node's name at now. Its error
// names the check that failed, never the key or the MAC.
type PrincipalVerifier func(key []byte, node, header string, now time.Time) (*Principal, error)

type principalKey struct{}

func principalFrom(ctx context.Context) *Principal {
	p, _ := ctx.Value(principalKey{}).(*Principal)
	return p
}

// FrontHandler returns the handler the front socket serves (tests).
func (s *Server) FrontHandler() http.Handler { return s.listenerHandler(listenFront) }

// frontAuth verifies every request on the front socket before anything
// else answers it, the mesh's router included: a request without a valid
// principal gets 401 and goes no further. A verified request's
// X-Maestro-Request-Id becomes <sub>/<id>, so the outcome cache, the
// durable acquisition replays and selector attempts are each principal's
// own: another principal's id is a new request, never a replay of a lease
// it does not hold.
func (s *Server) frontAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get(HeaderPrincipal)
		r.Header.Del(HeaderPrincipal)
		var p *Principal
		reason := ""
		switch {
		case s.cfg.VerifyPrincipal == nil || len(s.cfg.PrincipalKey) == 0:
			reason = "this daemon has no principal key"
		case header == "":
			reason = "missing " + HeaderPrincipal
		default:
			var err error
			if p, err = s.cfg.VerifyPrincipal(s.cfg.PrincipalKey, s.HubName(), header, time.Now()); err != nil {
				reason = "invalid " + HeaderPrincipal + ": " + principalReason(err)
			}
		}
		if reason != "" {
			writeErrorStatus(w, http.StatusUnauthorized, Errorf(CodeUsage, "%s", reason))
			return
		}
		if id := r.Header.Get(HeaderRequestID); id != "" {
			r.Header.Set(HeaderRequestID, p.Sub+"/"+id)
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), principalKey{}, p)))
	})
}

func principalReason(err error) string {
	if e, ok := err.(*Error); ok {
		return e.Message
	}
	return err.Error()
}

// stripPrincipal drops X-Mason-Principal on the listeners that never read
// it, so it reaches no handler and no peer.
func stripPrincipal(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Del(HeaderPrincipal)
		next.ServeHTTP(w, r)
	})
}

// frontCaller is the caller a verified principal makes: remote, named by
// its subject, with a shell only when it holds testDevices.shell (Mason's
// engine has no --allow-remote-shell).
func frontCaller(p *Principal, clientOutputs bool) Caller {
	return Caller{Remote: true, AllowShell: p.Has(PermTestDevicesShell), Addr: "principal " + p.Sub, Principal: p, ClientOutputs: clientOutputs}
}

// listenUnixSocket listens on path with mode 0600, after removing a stale
// socket there. A path the caller chose (callerDir) must sit in a private
// directory of this user, made 0700 when missing.
func listenUnixSocket(path string, callerDir bool) (net.Listener, error) {
	if callerDir {
		dir := filepath.Dir(path)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, WrapErr(CodeUsage, err)
		}
		st, err := os.Lstat(dir)
		if err != nil {
			return nil, WrapErr(CodeUsage, err)
		}
		if !privateHubSocketDir(st) {
			return nil, Errorf(CodeUsage, "socket directory %s must be a private directory (0700) owned by the current user", dir)
		}
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, fmt.Errorf("listen %s: %w", path, err)
	}
	_ = os.Chmod(path, 0o600)
	return ln, nil
}

// readyLine is the startup line: READY socket=… http=… pid=… as before,
// and with a front socket and no TCP listener READY socket=… front=… pid=….
func readyLine(sock, httpAddr, front string, pid int, webNote string) string {
	line := "READY socket=" + sock
	if front == "" || httpAddr != "" {
		line += " http=" + httpAddr
	}
	if front != "" {
		line += " front=" + front
	}
	return fmt.Sprintf("%s pid=%d%s", line, pid, webNote)
}
