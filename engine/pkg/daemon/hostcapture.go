package daemon

// hostcapture.go: the host's iPhone screen-capture permission
// (`/v1/host/capture-permission`). macOS gates the capture helper,
// MaestroDCapture, by its Camera permission, once per Mac. GET reads it;
// POST, on the admin socket only, asks for it when macOS has not decided,
// so the prompt shows on the Mac at once, and accepts it over Screen
// Sharing when the computer device's credentials are set.

import (
	"context"
	"net/http"
	"time"
)

// Capture permission states (CapturePermission.State).
const (
	CaptureAuthorized    = "authorized"
	CaptureNotDetermined = "not-determined"
	CaptureWaiting       = "waiting" // a request is in flight: the prompt is on screen
	CaptureDenied        = "denied"
	CaptureRestricted    = "restricted"
	CaptureUnsupported   = "unsupported" // not macOS
	CaptureUnknown       = "unknown"     // not checked yet
)

// CaptureAdminOnly is the refusal of a POST on any listener but the admin
// socket.
const CaptureAdminOnly = "the capture permission is requested only over the admin socket"

// CapturePermission is the host's capture permission as the engine last
// saw it.
type CapturePermission struct {
	// State is authorized, not-determined, waiting, denied, restricted,
	// unsupported or unknown.
	State string `json:"state"`
	// CheckedAt is when macOS last answered (zero before any answer).
	CheckedAt time.Time `json:"checkedAt"`
	// PromptedAt is when the latest request raised the prompt.
	PromptedAt *time.Time `json:"promptedAt,omitempty"`
	// ScreenSharing is the computer device's listing state: ready,
	// credentials-missing, login-unavailable or screen-sharing-off. Only
	// ready lets the engine accept the prompt itself.
	ScreenSharing string `json:"screenSharing"`
	// Accept is the latest attempt to accept the prompt over Screen
	// Sharing.
	Accept *CaptureAccept `json:"accept,omitempty"`
	// Accepting is true while an accept over Screen Sharing runs for the
	// request in flight. A request that started before Screen Sharing was
	// ready has none until the next prime (POST) starts one.
	Accepting bool `json:"accepting,omitempty"`
	// App is the app name the prompt shows.
	App string `json:"app"`
	// CheckError is why the latest check got no answer from macOS (the
	// helper did not build, launch or connect), while no check or request
	// has answered since; State is then the last answer, or unknown.
	CheckError string `json:"checkError,omitempty"`
}

// CaptureAccept is one attempt to accept the prompt over Screen Sharing.
// Result is accepted only when the helper then reported authorized.
type CaptureAccept struct {
	By     string    `json:"by"`     // "vnc"
	Result string    `json:"result"` // accepted | failed
	Error  string    `json:"error,omitempty"`
	At     time.Time `json:"at"`
}

// CapturePermissionResult answers both routes.
type CapturePermissionResult struct {
	Envelope
	CapturePermission
}

func (s *Server) hostCaptureRoutes(mux *http.ServeMux, kind listenerKind) {
	mux.HandleFunc("GET /v1/host/capture-permission", func(w http.ResponseWriter, r *http.Request) {
		s.answerCapture(w, r.Context(), s.deps.CapturePermission)
	})
	mux.HandleFunc("POST /v1/host/capture-permission", func(w http.ResponseWriter, r *http.Request) {
		if kind != listenUnix {
			writeErrorStatus(w, http.StatusForbidden, Forbidden("%s", CaptureAdminOnly))
			return
		}
		s.answerCapture(w, r.Context(), s.deps.PrimeCapture)
	})
}

func (s *Server) answerCapture(w http.ResponseWriter, ctx context.Context, get func(context.Context) CapturePermission) {
	p := CapturePermission{State: CaptureUnsupported}
	if get != nil {
		p = get(ctx)
	}
	WriteJSON(w, http.StatusOK, CapturePermissionResult{Envelope: Envelope{OK: true}, CapturePermission: p})
}
