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
//
// Mason's engine also serves the requests its cluster mesh's peers forward
// over mutually authenticated links (pkg/hub's cluster mode): the mesh kind.
// Each names its caller with the principal the entry node verified
// (ForwardedPrincipal), which the owning node takes as it is.

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

type listenerKind int

const (
	listenUnix  listenerKind = iota // the owner-only socket: local, full power
	listenFront                     // Mason's front socket: remote, caller named by X-Mason-Principal
	listenTCP                       // a TCP listener (maestro-d serve --http, maestro-d-hub)
	listenMesh                      // requests cluster peers forward: remote, caller named by the entry node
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
	// Addr is the client's address as masond saw it (no port), and Label
	// the client's label (X-Mason-Client-Label, cleaned as a lease label);
	// both are recorded with the client's device steps, and both may be
	// empty.
	Addr  string `json:"addr,omitempty"`
	Label string `json:"label,omitempty"`
	// HolderID is the holder session (X-Mason-Holder) the request was made
	// under, "" for none. It scopes the leases the request takes to that
	// session: another holder of the same key cannot use them.
	HolderID string `json:"hid,omitempty"`
}

var holderID = regexp.MustCompile(`^hs_[0-9a-z]{26}$`)

// ValidHolderID reports whether id has the form of a holder session's id.
func ValidHolderID(id string) bool { return holderID.MatchString(id) }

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

// RequestPrincipal is the verified principal of a request: the one the
// front socket's frontAuth verified, or the one a cluster peer forwarded
// (the mesh kind); nil for every other caller. The mesh's router forwards
// it with each request it sends a peer.
func RequestPrincipal(ctx context.Context) *Principal { return principalFrom(ctx) }

// ForwardedPrincipal is the caller of a request one cluster node forwards
// to another: the principal the entry node's engine verified, and the
// entry node's name. The owning node accepts it only from a frame on a
// mutually authenticated cluster link.
type ForwardedPrincipal struct {
	Sub   string   `json:"sub"`
	Role  string   `json:"role"`
	Perms []string `json:"perms"`
	Entry string   `json:"entry"`
	// Addr and Label are the principal's, for the owning node's records.
	Addr  string `json:"addr,omitempty"`
	Label string `json:"label,omitempty"`
	// HolderID is the principal's; a node one minor release older sends none.
	HolderID string `json:"hid,omitempty"`
}

// Forward is p as the entry node entry forwards it.
func (p *Principal) Forward(entry string) *ForwardedPrincipal {
	if p == nil {
		return nil
	}
	return &ForwardedPrincipal{Sub: p.Sub, Role: p.Role, Perms: append([]string{}, p.Perms...), Entry: entry, Addr: p.Addr, Label: p.Label, HolderID: p.HolderID}
}

type forwardedKey struct{}

// WithForwardedPrincipal records the caller a cluster peer's request frame
// named; the mesh kind's middleware makes the request's caller from it.
func WithForwardedPrincipal(ctx context.Context, p *ForwardedPrincipal) context.Context {
	return context.WithValue(ctx, forwardedKey{}, p)
}

// ForwardedPrincipalFrom is the caller WithForwardedPrincipal recorded, or nil.
func ForwardedPrincipalFrom(ctx context.Context) *ForwardedPrincipal {
	p, _ := ctx.Value(forwardedKey{}).(*ForwardedPrincipal)
	return p
}

// knownPerms keeps the test-device permission names this engine knows, in
// Mason's order: a peer one minor release ahead may send a name this one
// does not have, and it is dropped, as the principal verifier drops it.
func knownPerms(perms []string) []string {
	out := []string{}
	for _, name := range TestDevicePerms {
		if slices.Contains(perms, name) {
			out = append(out, name)
		}
	}
	return out
}

// meshCaller is the caller of a request a cluster peer forwarded, and the
// request it continues as. With a forwarded principal it is that principal,
// remote, its node the entry node, with a shell only when it holds
// testDevices.shell; its X-Maestro-Request-Id is the principal's own
// (<sub>/<id>), as frontAuth makes it on the entry. Without one (the mesh's
// own reads, which the router lets through) it is a remote caller with no
// principal.
func meshCaller(r *http.Request, clientOutputs bool) *http.Request {
	fp := ForwardedPrincipalFrom(r.Context())
	if fp == nil {
		return r.WithContext(withCaller(r.Context(), Caller{Remote: true, Addr: r.RemoteAddr, ClientOutputs: clientOutputs}))
	}
	p := &Principal{Sub: fp.Sub, Role: fp.Role, Perms: knownPerms(fp.Perms), Node: fp.Entry, Addr: fp.Addr, Label: LeaseLabel(fp.Label)}
	if ValidHolderID(fp.HolderID) {
		p.HolderID = fp.HolderID
	}
	if id := r.Header.Get(HeaderRequestID); id != "" && !strings.HasPrefix(id, p.Sub+"/") {
		r.Header.Set(HeaderRequestID, p.Sub+"/"+id)
	}
	c := Caller{Remote: true, AllowShell: p.Has(PermTestDevicesShell), Addr: "principal " + p.Sub + " via node " + fp.Entry,
		Principal: p, ClientOutputs: clientOutputs}
	ctx := context.WithValue(r.Context(), principalKey{}, p)
	return r.WithContext(withCaller(ctx, c))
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
func readyLine(sock, httpAddr, front string, pid int) string {
	line := "READY socket=" + sock
	if front == "" || httpAddr != "" {
		line += " http=" + httpAddr
	}
	if front != "" {
		line += " front=" + front
	}
	return fmt.Sprintf("%s pid=%d", line, pid)
}
