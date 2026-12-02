package daemon

// loglimit.go: GET and PUT /v1/logs/limit, the size past which the engine's
// daemon.log rotates (Mason's engine: masond keeps a short local tail of it
// while its logs are shipped). The limit lives only in the logger's memory,
// so masond sets it again after every engine start.

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

// LogLimit is the logger's rotation limit, as Config.LogLimit takes it.
type LogLimit interface {
	// MaxBytes is the size past which the log file rotates; 0 when it does
	// not.
	MaxBytes() int64
	// SetMaxBytes sets it; 0 turns rotation off.
	SetMaxBytes(n int64)
}

// LogLimitAdminOnly answers /v1/logs/limit anywhere but the unix socket.
const LogLimitAdminOnly = "the log limit is set only over the admin socket"

// LogLimitBody is GET /v1/logs/limit's answer and PUT's body.
type LogLimitBody struct {
	MaxBytes int64 `json:"maxBytes"`
}

// logLimitRoutes registers /v1/logs/limit on mux for a listener of kind:
// served on the unix socket, refused on every other listener. A daemon
// without a LogLimit (maestro-d's own) has no such route.
func (s *Server) logLimitRoutes(mux *http.ServeMux, kind listenerKind) {
	limit := s.cfg.LogLimit
	if limit == nil {
		return
	}
	if kind != listenUnix {
		mux.HandleFunc("/v1/logs/limit", func(w http.ResponseWriter, r *http.Request) {
			writeErrorStatus(w, http.StatusForbidden, Forbidden("%s", LogLimitAdminOnly))
		})
		return
	}
	mux.HandleFunc("GET /v1/logs/limit", func(w http.ResponseWriter, r *http.Request) {
		WriteJSON(w, http.StatusOK, LogLimitBody{MaxBytes: limit.MaxBytes()})
	})
	mux.HandleFunc("PUT /v1/logs/limit", func(w http.ResponseWriter, r *http.Request) {
		n, e := decodeLogLimit(r.Body)
		if e != nil {
			WriteError(w, e)
			return
		}
		limit.SetMaxBytes(n)
		w.WriteHeader(http.StatusNoContent)
	})
}

// decodeLogLimit reads a PUT /v1/logs/limit body: {"maxBytes": n}, n a
// whole number of bytes, 0 or more.
func decodeLogLimit(body io.Reader) (int64, *Error) {
	data, err := io.ReadAll(io.LimitReader(body, 4096))
	if err != nil {
		return 0, WrapErr(CodeUsage, err)
	}
	var b struct {
		MaxBytes *json.Number `json:"maxBytes"`
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	if err := dec.Decode(&b); err != nil {
		return 0, Errorf(CodeUsage, "invalid JSON body: %v", err)
	}
	if b.MaxBytes == nil {
		return 0, Errorf(CodeUsage, "maxBytes is required")
	}
	n, err := b.MaxBytes.Int64()
	if err != nil || n < 0 {
		return 0, Errorf(CodeUsage, "maxBytes must be a whole number of bytes, 0 or more, not %s", b.MaxBytes.String())
	}
	return n, nil
}
