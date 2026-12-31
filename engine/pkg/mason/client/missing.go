package client

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// notFound is masond's whole answer to a route it does not have, when it
// runs Mason 2.17 or earlier or the client named no version.
const notFound = "Not found"

// nodeReadLimit bounds the read of a node's version.
const nodeReadLimit = 5 * time.Second

// NameVersions wraps a transport to origin so that the refusal of a call
// the node does not have names its Mason version and this CLI's, version.
// A node that already names both is left as it is. The node's version is
// read from GET /api/v2/node at the first refusal that needs it, once. A
// host's is not named: it relays the refusals of its master.
func NameVersions(origin, version string) func(http.RoundTripper) http.RoundTripper {
	return func(inner http.RoundTripper) http.RoundTripper {
		return &missingCalls{inner: inner, origin: strings.TrimRight(origin, "/"), version: version}
	}
}

type missingCalls struct {
	inner           http.RoundTripper
	origin, version string

	mu   sync.Mutex
	read bool
	node string
}

// CloseIdleConnections is http.Client's hook to the inner transport.
func (m *missingCalls) CloseIdleConnections() {
	if c, ok := m.inner.(interface{ CloseIdleConnections() }); ok {
		c.CloseIdleConnections()
	}
}

// RoundTrip reads only a 400's or 404's body, and of that at most
// daemon.MissingBodyMax: every other answer passes unread.
func (m *missingCalls) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := m.inner.RoundTrip(req)
	if err != nil || req.Method == http.MethodHead || (res.StatusCode != http.StatusBadRequest && res.StatusCode != http.StatusNotFound) {
		return res, err
	}
	data, rest, whole := daemon.PeekRefusal(res.Body)
	if !whole {
		res.Body = struct {
			io.Reader
			io.Closer
		}{rest, res.Body}
		return res, nil
	}
	_ = res.Body.Close()
	out := daemon.RewriteRefusal(data, func(msg string) string { return m.complete(req.Context(), msg) })
	if req.Header.Get("Upgrade") != "" && res.StatusCode == http.StatusNotFound {
		// A refused WebSocket upgrade's body is one line of text.
		if text := strings.TrimSpace(string(data)); text == "" || text == notFound {
			out = []byte(m.complete(req.Context(), notFound) + "\n")
		}
	}
	res.Body = io.NopCloser(bytes.NewReader(out))
	if len(out) != len(data) {
		res.ContentLength = int64(len(out))
		res.Header.Set("Content-Length", strconv.Itoa(len(out)))
	}
	return res, nil
}

// complete adds the versions a missing call's message does not name; any
// other message is returned as it is.
func (m *missingCalls) complete(ctx context.Context, msg string) string {
	own := "this mason CLI is " + m.version
	node, client := daemon.MissingCallNames(msg)
	switch {
	case msg != notFound && !daemon.IsMissingCall(msg), client:
		return msg
	case node:
		return strings.TrimSuffix(msg, ")") + "; " + own + ")"
	}
	if v := m.nodeVersion(ctx); v != "" {
		return fmt.Sprintf("%s (%s runs Mason %s; %s)", msg, m.origin, v, own)
	}
	return msg + " (" + own + ")"
}

// nodeVersion is the Mason version GET /api/v2/node answers, or "" when it
// cannot be read or is a host's: the host answers for itself there, and
// forwards the other calls to its master. It is asked once, unless the request that asked ended.
func (m *missingCalls) nodeVersion(ctx context.Context) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.read {
		return m.node
	}
	node := m.readNode(ctx)
	if ctx.Err() == nil {
		m.read, m.node = true, node
	}
	return node
}

func (m *missingCalls) readNode(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, nodeReadLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.origin+"/api/v2/node", nil)
	if err != nil {
		return ""
	}
	res, err := m.inner.RoundTrip(req)
	if err != nil {
		return ""
	}
	defer res.Body.Close()
	var node struct {
		Role    string `json:"role"`
		Version string `json:"version"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&node) != nil || node.Role == "host" {
		return ""
	}
	return daemon.ReadMasonVersion(node.Version)
}

// workerRouteRE is a worker's sentence for a route it does not have
// (missingRouteSentence, src/shared/cliVersion.ts).
var workerRouteRE = regexp.MustCompile(`^This worker runs Mason \S+ and has no `)

// WorkerMissingRoute reports whether e is a worker's 404 for a route only
// other nodes have, and the versions the message names after a bare Not
// found, " (…)". A worker on Mason 2.17 or earlier says Not found and nothing
// more specific. A later master or host names itself, and its own message
// says more than the caller can.
func (e *StatusError) WorkerMissingRoute() (note string, ok bool) {
	if note, bare := e.BareNotFound(); bare {
		return note, true
	}
	return "", e.Status == http.StatusNotFound && workerRouteRE.MatchString(e.Message)
}

// BareNotFound reports whether e is a 404 that says Not found and nothing
// more specific, as a node on Mason 2.17 or earlier answers a route it does
// not have, and the versions the message names after it, " (…)".
func (e *StatusError) BareNotFound() (note string, ok bool) {
	if e.Status != http.StatusNotFound {
		return "", false
	}
	note, ok = strings.CutPrefix(e.Message, notFound)
	if !ok || (note != "" && !strings.HasPrefix(note, " (")) {
		return "", false
	}
	return note, true
}
