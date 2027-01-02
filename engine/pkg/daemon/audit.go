package daemon

// audit.go: what the daemon records of each device step (pkg/audit), and
// the admin socket's routes masond reads the records through.
//
// A request's record context is its principal (sub, label and address, the
// entry node), the lease it runs under (hubd puts it on the context with
// WithLeaseInfo) and, for a step list or a flow, the flow id the handler
// made. GET /v1/audit and POST /v1/audit/ack are served on the unix socket
// only; every other listener answers them 403, as /v1/hub/cluster.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strconv"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/executor"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// AuditContentType types GET /v1/audit's answer. The mesh router rewrites
// the ids in an application/json answer and sends this one raw, so the
// records leave as they were spooled.
const AuditContentType = "application/vnd.mason.audit+json"

// HeaderFlowID carries the flow id of a step list or flow request; its
// records carry it as flowId.
const HeaderFlowID = "X-Mason-Flow-Id"

// AuditAdminOnly is the refusal of the audit routes off the unix socket.
const AuditAdminOnly = "the audit records are read on the engine's admin socket only"

// LeaseInfo names the lease a request runs under, in its local form, and
// the lease's label.
type LeaseInfo struct {
	ID    string
	Label string
}

type leaseInfoKey struct{}

// WithLeaseInfo records the lease a request runs under (hubd's lease gate).
func WithLeaseInfo(ctx context.Context, l LeaseInfo) context.Context {
	return context.WithValue(ctx, leaseInfoKey{}, l)
}

// LeaseInfoFrom is the lease WithLeaseInfo recorded.
func LeaseInfoFrom(ctx context.Context) (LeaseInfo, bool) {
	l, ok := ctx.Value(leaseInfoKey{}).(LeaseInfo)
	return l, ok
}

// RecordContextFrom is a request's record context: its principal's sub,
// label, address and node, or the description of a caller without one,
// and the lease it runs under.
func RecordContextFrom(r *http.Request) audit.Origin {
	return RecordContext(r.Context())
}

// RecordContext is RecordContextFrom for a context.
func RecordContext(ctx context.Context) audit.Origin {
	c := CallerFrom(ctx)
	o := audit.Origin{Principal: DescribeCaller(c)}
	if p := c.Principal; p != nil {
		o.Principal, o.Label, o.Address, o.EntryNode = p.Sub, p.Label, p.Addr, p.Node
	}
	if l, ok := LeaseInfoFrom(ctx); ok {
		o.LeaseID = l.ID
	}
	return o
}

// Audit is the daemon's recorder (hubd records lease actions with it).
func (s *Server) Audit() *audit.Recorder { return s.audit }

// newFlowID is a flow id: 16 random hex.
func newFlowID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// beginFlow makes a step list's, flow's or compound one-shot's flow id, answers it in
// X-Mason-Flow-Id, and returns the record context its records carry.
func (s *Server) beginFlow(w http.ResponseWriter, r *http.Request) audit.Origin {
	o := RecordContextFrom(r)
	if s.audit.Enabled() {
		o.FlowID = newFlowID()
		w.Header().Set(HeaderFlowID, o.FlowID)
	}
	return o
}

// compoundStep is whether step runs other steps: runFlow, repeat, retry.
func compoundStep(step flow.Step) bool {
	switch step.(type) {
	case *flow.RunFlowStep, *flow.RepeatStep, *flow.RetryStep:
		return true
	}
	return false
}

// stepRecorder is the per-call recorder of a step list's or flow's steps on
// device: each executed step is one step record under o's flow id, refused
// with the denial's reason once the caller's policy denied the call. steps
// are all the call runs, hooks included, as written, and env the maps that
// become their variables. It gives o the call's Secrets, which learn from
// them which variables the call types and which the executor fills with the
// call's secret-named and typed values. So every record made with o (the
// steps', and the handler's own command or flow record) holds a typed
// variable as its length and none of these values in its error text.
func (s *Server) stepRecorder(ctx context.Context, o *audit.Origin, device string, steps []flow.Step, env ...map[string]string) context.Context {
	if !s.audit.Enabled() {
		return ctx
	}
	o.Secrets = &audit.Secrets{}
	o.Secrets.AddSteps(steps, env...)
	so := *o
	return executor.WithStepRecorder(ctx, func(sr executor.StepRecord) {
		result, errText, cost := audit.ResultRefused, sr.Error, (*float64)(nil)
		if !sr.Refused {
			result, errText, cost = audit.Outcome(sr.Success, sr.Error, sr.AI)
		}
		s.audit.Record(audit.Entry{Origin: so, Device: device, Kind: audit.KindStep, Name: sr.Name, Args: sr.Args,
			Result: result, Error: errText, Start: sr.Start, Duration: time.Duration(sr.DurationMs) * time.Millisecond, CostUSD: cost})
	}, o.Secrets)
}

// record writes one record of a request on device.
func (s *Server) record(o audit.Origin, device string, kind audit.Kind, name string, args any, result audit.Result, errText string, start time.Time, cost *float64) {
	if !s.audit.Enabled() {
		return
	}
	s.audit.Record(audit.Entry{Origin: o, Device: device, Kind: kind, Name: name, Args: args, Result: result,
		Error: errText, Start: start, Duration: time.Since(start), CostUSD: cost})
}

// recordRejected records an eval or vars call its handler refused as a bad
// request: failed, with e's message and what of the body could be read.
func (s *Server) recordRejected(r *http.Request, device, name string, args map[string]any, e *Error) {
	s.record(RecordContextFrom(r), device, audit.KindCommand, name, args, audit.ResultFailed, e.Message, time.Now(), nil)
}

// rejectedVars is a refused vars body as a record's args: {"vars": <the
// object as sent>}, its secret-named entries reduced by RedactArgs at any
// depth; {} when it is not an object.
func rejectedVars(raw []byte) map[string]any {
	var v map[string]any
	if json.Unmarshal(raw, &v) != nil || v == nil {
		return map[string]any{}
	}
	return map[string]any{"vars": v}
}

// stepResultOf is a step result as a record's result and error.
func stepResultOf(res StepResult) (audit.Result, string) {
	if res.OK {
		return audit.ResultOK, ""
	}
	msg := res.Message
	if res.Error != nil {
		if res.Error.Code == CodeForbidden {
			return audit.ResultRefused, res.Error.Message
		}
		msg = res.Error.Message
	}
	return audit.ResultFailed, msg
}

// auditRoutes registers the admin routes on the unix socket's mux, and the
// refusal on every other listener's.
func (s *Server) auditRoutes(mux *http.ServeMux, kind listenerKind) {
	if kind != listenUnix {
		mux.HandleFunc("/v1/audit", func(w http.ResponseWriter, r *http.Request) {
			writeErrorStatus(w, http.StatusForbidden, Forbidden("%s", AuditAdminOnly))
		})
		mux.HandleFunc("/v1/audit/", func(w http.ResponseWriter, r *http.Request) {
			writeErrorStatus(w, http.StatusForbidden, Forbidden("%s", AuditAdminOnly))
		})
		return
	}
	src, ok := s.cfg.Audit.(audit.Source)
	if !ok {
		return
	}
	mux.HandleFunc("GET /v1/audit", func(w http.ResponseWriter, r *http.Request) { s.handleAuditRead(w, r, src) })
	mux.HandleFunc("POST /v1/audit/ack", func(w http.ResponseWriter, r *http.Request) { s.handleAuditAck(w, r, src) })
}

// handleAuditRead answers GET /v1/audit?after=<seq>&limit=<n>&wait=<s>:
// {"records": [...], "last": <seq>, "spool": <id>}, the records as they
// were spooled, the last seq and the spool's id, within which seqs count.
func (s *Server) handleAuditRead(w http.ResponseWriter, r *http.Request, src audit.Source) {
	q := r.URL.Query()
	after, limit, wait := uint64(0), audit.MaxReadLimit, time.Duration(0)
	var err error
	if v := q.Get("after"); v != "" {
		if after, err = strconv.ParseUint(v, 10, 64); err != nil {
			WriteError(w, Errorf(CodeUsage, "audit: after must be a sequence number, not %q", v))
			return
		}
	}
	if v := q.Get("limit"); v != "" {
		if limit, err = strconv.Atoi(v); err != nil || limit < 1 || limit > audit.MaxReadLimit {
			WriteError(w, Errorf(CodeUsage, "audit: limit must be 1 to %d, not %q", audit.MaxReadLimit, v))
			return
		}
	}
	if v := q.Get("wait"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 || time.Duration(n)*time.Second > audit.MaxReadWait {
			WriteError(w, Errorf(CodeUsage, "audit: wait must be 0 to %d seconds, not %q", int(audit.MaxReadWait/time.Second), v))
			return
		}
		wait = time.Duration(n) * time.Second
	}
	stop := make(chan struct{})
	defer context.AfterFunc(r.Context(), func() { close(stop) })()
	recs, last, err := src.Read(after, limit, wait, stop)
	if err != nil {
		WriteError(w, Errorf(CodeDaemonUnavailable, "audit: %v", err))
		return
	}
	raw := make([]json.RawMessage, len(recs))
	for i, rec := range recs {
		raw[i] = rec
	}
	body, _ := json.Marshal(struct {
		Records []json.RawMessage `json:"records"`
		Last    uint64            `json:"last"`
		Spool   string            `json:"spool"`
	}{raw, last, src.ID()})
	w.Header().Set("Content-Type", AuditContentType)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(append(body, '\n'))
}

// handleAuditAck answers POST /v1/audit/ack {"seq": n, "spool": id}: the
// spool lets go of every record up to n. An ack naming another spool (one
// read before the audit directory was replaced) is refused, 400, and lets
// go of nothing.
func (s *Server) handleAuditAck(w http.ResponseWriter, r *http.Request, src audit.Source) {
	var req struct {
		Seq   *uint64 `json:"seq"`
		Spool string  `json:"spool"`
	}
	if e := DecodeBody(r, &req); e != nil {
		WriteError(w, e)
		return
	}
	if req.Seq == nil {
		WriteError(w, Errorf(CodeUsage, "audit ack: seq is required"))
		return
	}
	if req.Spool != "" && req.Spool != src.ID() {
		WriteError(w, Errorf(CodeUsage, "audit ack: spool %s is not this engine's (%s)", req.Spool, src.ID()))
		return
	}
	if err := src.Ack(*req.Seq); err != nil {
		WriteError(w, Errorf(CodeDaemonUnavailable, "audit ack: %v", err))
		return
	}
	WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// deviceModel is a device's model and platform from the registry: its
// record when that names a model, else the listing, else the record.
func (s *Server) deviceModel(id string) (model, platform string, ok bool) {
	rec, found := s.registry.Record(id)
	if found && rec.Model != "" {
		return rec.Model, rec.Platform, true
	}
	if d, listed := s.registry.Lookup(id); listed {
		return d.Model, d.Platform, true
	}
	return rec.Model, rec.Platform, found
}

// recordCommand records a one-shot command: its result, error and AI spend
// mapped from its outcome as a step's are (audit.Outcome), refused when the
// caller's policy denied it.
func (s *Server) recordCommand(o audit.Origin, device, name string, args map[string]any, out *executor.StepOutcome, res StepResult, start time.Time) {
	if !s.audit.Enabled() {
		return
	}
	if res.Error != nil && res.Error.Code == CodeForbidden {
		s.record(o, device, audit.KindCommand, name, args, audit.ResultRefused, res.Error.Message, start, nil)
		return
	}
	success, errText := res.OK, ""
	var data any
	if out != nil {
		success = success && out.Success
		data = out.Data
	}
	if !success {
		_, errText = stepResultOf(res)
	}
	result, errText, cost := audit.Outcome(success, errText, data)
	s.record(o, device, audit.KindCommand, name, args, result, errText, start, cost)
}

// flowName is a flow record's name: the flow's name, or its file's base
// name.
func flowName(f *flow.Flow) string {
	if f.Config.Name != "" {
		return f.Config.Name
	}
	if f.SourcePath != "" {
		return filepath.Base(f.SourcePath)
	}
	return "inline"
}

// flowRecordArgs are a flow record's args, from the parsed flow: its app,
// env (--env merged), tags, properties, where it came from and the test
// options. The flow's steps are not copied: each one that runs is its own
// step record.
func flowRecordArgs(f *flow.Flow, req FlowRequest) map[string]any {
	source := "inline"
	switch {
	case req.Bundle != nil:
		source = "bundle:" + req.Bundle.Root
	case req.File != "":
		source = req.File
	}
	args := map[string]any{"source": source}
	if f.Config.AppID != "" {
		args["appId"] = f.Config.AppID
	}
	if f.Config.URL != "" {
		args["url"] = f.Config.URL
	}
	if len(f.Config.Env) > 0 {
		args["env"] = f.Config.Env
	}
	if len(f.Config.Tags) > 0 {
		args["tags"] = f.Config.Tags
	}
	if len(f.Config.Properties) > 0 {
		args["properties"] = f.Config.Properties
	}
	if req.Test != nil {
		args["test"] = req.Test
	}
	return args
}

// recordInstall records an installApp: the app as the caller named it (a
// blob: ref, or a path), its app id and the URL as daemon.log writes it,
// with the answer's result.
func (s *Server) recordInstall(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.audit.Enabled() {
			h(w, r)
			return
		}
		var req InstallRequest
		if body, err := io.ReadAll(io.LimitReader(r.Body, 32<<20)); err == nil {
			_ = json.Unmarshal(body, &req)
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		args := map[string]any{}
		if req.App != "" {
			args["app"] = req.App
		}
		if req.AppID != "" {
			args["appId"] = req.AppID
		}
		if req.URL != "" {
			args["url"] = redactedURL(req.URL)
		}
		s.recordAnswer(w, r, h, audit.KindInstall, "installApp", args)
	}
}

// recordUninstall records an uninstallApp with its app id.
func (s *Server) recordUninstall(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.audit.Enabled() {
			h(w, r)
			return
		}
		s.recordAnswer(w, r, h, audit.KindInstall, "uninstallApp", map[string]any{"appId": r.PathValue("appId")})
	}
}

// recordAnswer runs h and records its answer: ok on a 2xx, refused on a
// 403, else failed with the error's message.
func (s *Server) recordAnswer(w http.ResponseWriter, r *http.Request, h http.HandlerFunc, kind audit.Kind, name string, args map[string]any) {
	cw := &captureWriter{ResponseWriter: w}
	start := time.Now()
	h(cw, r)
	result, errText := audit.ResultOK, ""
	if cw.status >= 300 {
		result = audit.ResultFailed
		if cw.status == http.StatusForbidden {
			result = audit.ResultRefused
		}
		var env struct {
			Error *ErrorBody `json:"error"`
		}
		if json.Unmarshal(cw.body.Bytes(), &env) == nil && env.Error != nil {
			errText = env.Error.Message
		}
	}
	s.record(RecordContextFrom(r), r.PathValue("id"), kind, name, args, result, errText, start, nil)
}

// captureWriter keeps a response's status and the start of its body.
type captureWriter struct {
	http.ResponseWriter
	status int
	body   bytes.Buffer
}

func (c *captureWriter) WriteHeader(status int) {
	if c.status == 0 {
		c.status = status
	}
	c.ResponseWriter.WriteHeader(status)
}

func (c *captureWriter) Write(p []byte) (int, error) {
	if c.status == 0 {
		c.status = http.StatusOK
	}
	if c.body.Len() < 64<<10 {
		c.body.Write(p)
	}
	return c.ResponseWriter.Write(p)
}

func (c *captureWriter) Unwrap() http.ResponseWriter { return c.ResponseWriter }
