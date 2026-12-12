package daemon

// hostbrowsers.go: the host's browser probe (`/v1/host/browsers`). GET
// answers the browser pool's state at once, during a probe too; POST, on
// the admin socket only, starts a probe (Re-check) and answers the state
// with the probe checking. Without a pool (a plain daemon, or Mason's
// engine with MASON_ENGINE_DISCOVERY=mock) both answer UNSUPPORTED.

import "net/http"

// BrowsersAdminOnly is the refusal of a POST on any listener but the admin
// socket.
const BrowsersAdminOnly = "the browser probe is started only over the admin socket"

// BrowsersResult answers both routes.
type BrowsersResult struct {
	Envelope
	BrowsersState
}

func (s *Server) hostBrowsersRoutes(mux *http.ServeMux, kind listenerKind) {
	mux.HandleFunc("GET /v1/host/browsers", func(w http.ResponseWriter, r *http.Request) {
		s.answerBrowsers(w, func(p BrowserPool) BrowsersState {
			if kind != listenUnix {
				return publicBrowsers(p.State())
			}
			return p.State()
		})
	})
	mux.HandleFunc("POST /v1/host/browsers/check", func(w http.ResponseWriter, r *http.Request) {
		if kind != listenUnix {
			writeErrorStatus(w, http.StatusForbidden, Forbidden("%s", BrowsersAdminOnly))
			return
		}
		s.answerBrowsers(w, func(p BrowserPool) BrowsersState { return p.Check() })
	})
}

// ProbeFailed is the error a listener other than the admin socket answers
// for a failed probe, in place of the probe's own text.
const ProbeFailed = "the browser probe failed"

// publicBrowsers is the state as the front socket and TCP callers see it:
// without the browser's path on the host, the fingerprint of its version
// and GPU driver, or the probe's raw error, which can name host paths.
// Only the admin socket's caller (the node, and through it the master)
// gets those.
func publicBrowsers(st BrowsersState) BrowsersState {
	if st.Probe == nil {
		return st
	}
	p := *st.Probe
	p.Binary, p.Fingerprint = "", ""
	if p.Error != "" {
		p.Error = ProbeFailed
	}
	st.Probe = &p
	return st
}

func (s *Server) answerBrowsers(w http.ResponseWriter, get func(BrowserPool) BrowsersState) {
	if s.deps.Browsers == nil {
		WriteError(w, Errorf(CodeUnsupported, "this daemon has no browser devices: only a hub probes its browser"))
		return
	}
	state := get(s.deps.Browsers)
	if state.Supported == nil {
		state.Supported = []string{}
	}
	WriteJSON(w, http.StatusOK, BrowsersResult{Envelope: Envelope{OK: true}, BrowsersState: state})
}
