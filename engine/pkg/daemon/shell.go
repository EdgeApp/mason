package daemon

// shell.go: the leased device shell (`POST /v1/devices/{id}/shell`). A
// caller names a read-only query on core.ShellAllowlist and gives its
// arguments; the query builds the command, Deps.DeviceShell runs it in the
// device's shell, and the query parses the output into the answer. It runs
// only on a hub, behind the hub's lease gate, so only the device's lease
// holder reaches it. The device need not be attached.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// ShellRequest is the body of POST /v1/devices/{id}/shell. It has no
// command field: a body with any other field is refused.
type ShellRequest struct {
	// Query is an allowlisted query's name ("packageInfo").
	Query string `json:"query"`
	// Args are the query's arguments ({"package": "com.android.chrome"}).
	Args map[string]string `json:"args,omitempty"`
}

// ShellResult answers a shell query: data is {query, …the query's fields}.
type ShellResult struct {
	Envelope
	Device string         `json:"device"`
	Data   map[string]any `json:"data"`
}

func (s *Server) handleShell(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	start := time.Now()
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	// What the caller sent, as the audit record's args. Its name carries
	// the query only when the allowlist knows it: a refused query (any
	// text, up to the body's limit) stays in the args alone.
	var sent map[string]any
	_ = json.Unmarshal(body, &sent)
	if sent == nil {
		sent = map[string]any{}
	}
	name := "shell"
	if q, ok := sent["query"].(string); ok {
		if known, ok := core.LookupShellQuery(q); ok {
			name = "shell:" + known.Name
		}
	}
	data, e := s.runShell(r, id, body)
	if e != nil {
		result := audit.ResultFailed
		if e.Code == CodeForbidden {
			result = audit.ResultRefused
			s.LogForbidden(r, e)
		}
		s.record(RecordContextFrom(r), id, audit.KindCommand, name, sent, result, string(e.Code)+": "+e.Message, start, nil)
		WriteError(w, e)
		return
	}
	s.record(RecordContextFrom(r), id, audit.KindCommand, name, sent, audit.ResultOK, "", start, nil)
	WriteJSON(w, http.StatusOK, ShellResult{Envelope: Envelope{OK: true}, Device: id, Data: data})
}

// runShell checks a shell request in order (a hub, the body, the
// allowlist, the arguments, the device) and runs it.
func (s *Server) runShell(r *http.Request, id string, body []byte) (map[string]any, *Error) {
	if s.cfg.Hub == nil {
		return nil, Errorf(CodeLeaseRequired, "shell runs only on a leased device, and daemon %s is not a hub", s.cfg.Name)
	}
	var req ShellRequest
	if len(bytes.TrimSpace(body)) > 0 {
		if !json.Valid(body) {
			return nil, Errorf(CodeUsage, "shell: invalid JSON body")
		}
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			var typed *json.UnmarshalTypeError
			if errors.As(err, &typed) {
				return nil, Errorf(CodeUsage, "shell: invalid JSON body: %v", err)
			}
			return nil, Forbidden("shell runs named read-only queries only; a command string is refused (%v)", err)
		}
	}
	q, ok := core.LookupShellQuery(req.Query)
	if !ok {
		if req.Query == "" {
			return nil, Errorf(CodeUsage, "shell: query is required (allowed: %s)", core.ShellQueryNames())
		}
		return nil, Forbidden("shell: %s is not on the read-only allowlist (allowed: %s)", req.Query, core.ShellQueryNames()).
			WithDetails("query", req.Query)
	}
	if err := q.CheckArgs(req.Args); err != nil {
		return nil, Errorf(CodeUsage, "%v", err)
	}
	if s.remote(id) != nil {
		return nil, Errorf(CodeUsage, "shell: a Device Farm device has no device shell")
	}
	platform := s.devicePlatform(id)
	if platform == "" {
		return nil, Errorf(CodeDeviceNotFound, "device %s not found", id)
	}
	if !q.Supports(platform) {
		return nil, Errorf(CodeUnsupported, "shell %s runs on %s devices, and %s is %s", q.Name, strings.Join(q.Platforms, ", "), id, platform)
	}
	if s.deps.DeviceShell == nil {
		return nil, Errorf(CodeInternal, "shell: no device shell configured")
	}
	if e := s.verifyBinding(r.Context(), id); e != nil {
		return nil, e
	}
	s.idle.Hold()
	defer s.idle.Release()
	logger.Info("Shell %s on %s for %s", q.Name, id, DescribeCaller(CallerFrom(r.Context())))
	out, err := s.deps.DeviceShell(r.Context(), id, platform, q.Command(req.Args))
	if err != nil {
		return nil, WrapErr(CodeDeviceError, err)
	}
	fields, err := q.Parse(out, req.Args)
	if err != nil {
		return nil, Errorf(CodeCommandFailed, "%v", err)
	}
	data := map[string]any{"query": q.Name}
	for k, v := range fields {
		data[k] = v
	}
	return data, nil
}
