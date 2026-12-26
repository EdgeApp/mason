package daemon

// forward_connect.go: the daemon's part of a port forward's stream. The
// master's engine carries each forward of a broker's session to the
// forward's connect route on the device's node, POST
// /v1/devices/{id}/forwards/{fid}/connect: it serves that request through
// its own front handler, the mesh's routing included, as the session's
// caller (ServeAsPrincipal), and the mesh sends it to the owner as a
// long-lived bulk exchange (pkg/hub, IsForwardConnectPath).

import (
	"context"
	"net/http"
	"net/url"
	"strings"
)

// ForwardConnectPath is the connect route of forward fid on device.
func ForwardConnectPath(device, fid string) string {
	return "/v1/devices/" + url.PathEscape(device) + "/forwards/" + url.PathEscape(fid) + "/connect"
}

// IsForwardConnectPath reports whether p is a forward's connect route,
// /v1/devices/{id}/forwards/{fid}/connect.
func IsForwardConnectPath(p string) bool {
	seg := strings.Split(strings.TrimPrefix(p, "/"), "/")
	return len(seg) == 6 && seg[0] == "v1" && seg[1] == "devices" && seg[2] != "" && seg[3] == "forwards" &&
		seg[4] != "" && seg[5] == "connect"
}

// HubUnknown reports a DEVICE_NOT_FOUND that says nothing of the device:
// the mesh has no hub of the id's name (details.hub). An engine that just
// started answers it until it is told its cluster, so a forward there may
// well still stand.
func HubUnknown(e *Error) bool {
	_, named := e.Details["hub"]
	return e.Code == CodeDeviceNotFound && named
}

// ServeAsPrincipal serves r through the front socket's handler as p, a
// caller the daemon already verified (a forward session's, on the front
// socket): past the principal check, as if r had come with p's signed
// header. A daemon without a front socket, or a nil p, refuses it.
func (s *Server) ServeAsPrincipal(w http.ResponseWriter, r *http.Request, p *Principal) {
	h := s.front.Load()
	if h == nil || p == nil {
		writeErrorStatus(w, http.StatusUnauthorized, Errorf(CodeUsage, "this request needs a principal on a front socket"))
		return
	}
	(*h).ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), principalKey{}, p)))
}
