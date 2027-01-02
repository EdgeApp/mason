// Package daemon implements the maestro-d background process: a
// long-lived server that holds driver connections to one or more devices
// and executes individual YAML commands on request over a unix socket (and
// optionally TCP). The CLI, the REST API and the JavaScript library all
// speak the JSON protocol defined in this file.
//
// This package is not part of upstream maestro-runner. It depends on
// pkg/executor, pkg/flow, pkg/core, pkg/report, pkg/simulator and
// pkg/emulator, but never on pkg/cli: driver construction and device
// discovery are injected through Deps so pkg/cli can import this package.
package daemon

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/executor"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// APIVersion is bumped when the wire protocol changes incompatibly. A
// client refuses to talk to a daemon with a different major version.
const APIVersion = "1"

// Code identifies a failure class. Each code maps to exactly one CLI exit
// code and one HTTP status so all three surfaces agree.
type Code string

const (
	// CodeCommandFailed: the step ran and failed (assertion false, element
	// not found, timeout, script threw). Exit 1 / HTTP 422.
	CodeCommandFailed Code = "COMMAND_FAILED"
	// CodeUsage: unknown command, bad flags, unparsable step/YAML, unknown
	// device, bad request body. Exit 2 / HTTP 400.
	CodeUsage      Code = "USAGE"
	CodeHubRunning Code = "HUB_RUNNING"
	// CodeDaemonUnavailable: could not connect to or spawn the daemon, API
	// version mismatch, daemon shutting down. Exit 3 / HTTP 503.
	CodeDaemonUnavailable Code = "DAEMON_UNAVAILABLE"
	// CodeDeviceError: driver/device failure — attach failed, device
	// disconnected, WDA/UIA2 died, driver panic. Exit 4 / HTTP 502.
	CodeDeviceError Code = "DEVICE_ERROR"
	// CodeBusy: the device has a step in flight and the caller asked not to
	// wait. Exit 5 / HTTP 409.
	CodeBusy Code = "BUSY"
	// CodeDeviceExternal: refusing to shut down a device the daemon did not
	// boot without force. Exit 5 / HTTP 409.
	CodeDeviceExternal Code = "DEVICE_EXTERNAL"
	// CodeDeviceInUse: something holds the device: a lease or reservation,
	// another daemon's attachment, or the hub's own preparation or recovery
	// of it. Exit 5 / HTTP 409; details.heldBy names which (HeldBy*), and
	// details.since when it began, where the hub knows.
	CodeDeviceInUse Code = "DEVICE_IN_USE"
	// CodeDeviceNotFound: no such device is connected or booted. Exit 4 /
	// HTTP 404.
	CodeDeviceNotFound Code = "DEVICE_NOT_FOUND"
	// CodeDeviceNotAttached: the device exists but has no driver; the CLI
	// auto-attaches instead of surfacing this. Exit 2 / HTTP 404.
	CodeDeviceNotAttached Code = "DEVICE_NOT_ATTACHED"
	// CodeInterrupted: the client cancelled (Ctrl-C) and the in-flight step
	// was cancelled with it. Exit 130.
	CodeInterrupted Code = "INTERRUPTED"
	// CodeInternal: a bug in the daemon. Exit 4 / HTTP 500.
	CodeInternal Code = "INTERNAL"
	// CodeForbidden: a remote caller asked for something only a local
	// caller may do — a host path, runShell, ?cwd=, a web attach. Exit 2 /
	// HTTP 403; details name the denied step and field.
	CodeForbidden Code = "FORBIDDEN"
	// CodePeerUnavailable: the hub that owns the device cannot be reached
	// over the mesh. Exit 3 / HTTP 503; details.hub names it. Clients retry
	// it with the same request id.
	CodePeerUnavailable Code = "PEER_UNAVAILABLE"
	// CodeHubNameTaken: a peer's hello used a name already in the mesh.
	// Exit 5 / HTTP 409.
	CodeHubNameTaken Code = "HUB_NAME_TAKEN"
	// CodeHubVersion: a peer speaks another API version. Exit 5 / HTTP 409.
	CodeHubVersion Code = "HUB_VERSION"
	// CodeLeaseRequired: a mutating request on a hub without the device's
	// lease. Exit 5 / HTTP 409.
	CodeLeaseRequired Code = "LEASE_REQUIRED"
	// CodeLeaseExpired: the request's lease has expired or was released.
	// Exit 5 / HTTP 409.
	CodeLeaseExpired Code = "LEASE_EXPIRED"
	// CodeLeaseNotStarted: the request's lease is a reservation whose
	// window has not started; details.startsAt says when it does. Exit 5 /
	// HTTP 409.
	CodeLeaseNotStarted Code = "LEASE_NOT_STARTED"
	// CodeCaptureUnavailable: the device has no screen capture, or its
	// capture failed or produced no frames. Exit 4 / HTTP 503;
	// details.reason names why (pkg/capture's reasons: simulator,
	// unsupported-platform, no-frames, …). The X-Maestro-Error-Code header
	// tells it from DAEMON_UNAVAILABLE's 503.
	CodeCaptureUnavailable Code = "CAPTURE_UNAVAILABLE"
	// CodeUnsupported: this host or device cannot do what was asked — a
	// device with no traffic shaper configured on its host, or airplane
	// mode on iOS. Exit 2 / HTTP 501.
	CodeUnsupported Code = "UNSUPPORTED"
	// CodeCapabilityUnavailable: the device, or the node that owns it,
	// cannot do what the lease or request requires: a lease with
	// require portForward on a device that cannot forward (a cloud device,
	// a TV, a phone with no known address, a node whose engine predates
	// forwarding), or a forward route on a lease granted without it.
	// Exit 2 / HTTP 501.
	CodeCapabilityUnavailable Code = "CAPABILITY_UNAVAILABLE"
	// CodeForwardLimit: the lease already holds the most forwards a lease
	// may (6). Exit 5 / HTTP 409.
	CodeForwardLimit Code = "FORWARD_LIMIT"
	// CodeNoForwardPort: the node's --forward-ports range has no free
	// port. Exit 3 / HTTP 503.
	CodeNoForwardPort Code = "NO_FORWARD_PORT"
	// CodeHolderEnded: a lease was asked for under a holder session
	// (X-Mason-Holder) that has ended; the agent starts a new one. Exit 5 /
	// HTTP 410; details.holderId names it.
	CodeHolderEnded Code = "HOLDER_ENDED"
)

// Codes lists every code, for tables and tests.
var Codes = []Code{
	CodeCommandFailed, CodeUsage, CodeHubRunning, CodeDaemonUnavailable, CodeDeviceError, CodeBusy,
	CodeDeviceExternal, CodeDeviceInUse, CodeDeviceNotFound, CodeDeviceNotAttached,
	CodeInterrupted, CodeInternal, CodeForbidden, CodePeerUnavailable, CodeHubNameTaken,
	CodeHubVersion, CodeLeaseRequired, CodeLeaseExpired, CodeLeaseNotStarted, CodeCaptureUnavailable, CodeUnsupported,
	CodeCapabilityUnavailable, CodeForwardLimit, CodeNoForwardPort, CodeHolderEnded,
}

// ExitCode returns the CLI exit status for the code.
func (c Code) ExitCode() int {
	switch c {
	case "":
		return 0
	case CodeCommandFailed:
		return 1
	case CodeUsage, CodeHubRunning, CodeDeviceNotAttached, CodeForbidden, CodeUnsupported, CodeCapabilityUnavailable:
		return 2
	case CodeDaemonUnavailable, CodePeerUnavailable, CodeNoForwardPort:
		return 3
	case CodeDeviceError, CodeDeviceNotFound, CodeInternal, CodeCaptureUnavailable:
		return 4
	case CodeBusy, CodeDeviceExternal, CodeDeviceInUse, CodeHubNameTaken, CodeHubVersion, CodeLeaseRequired, CodeLeaseExpired, CodeLeaseNotStarted,
		CodeForwardLimit, CodeHolderEnded:
		return 5
	case CodeInterrupted:
		return 130
	}
	return 4
}

// HTTPStatus returns the HTTP status for the code.
func (c Code) HTTPStatus() int {
	switch c {
	case "":
		return http.StatusOK
	case CodeCommandFailed:
		return http.StatusUnprocessableEntity
	case CodeHubRunning:
		return http.StatusConflict
	case CodeUsage:
		return http.StatusBadRequest
	case CodeDaemonUnavailable, CodePeerUnavailable, CodeCaptureUnavailable, CodeNoForwardPort:
		return http.StatusServiceUnavailable
	case CodeDeviceError:
		return http.StatusBadGateway
	case CodeForbidden:
		return http.StatusForbidden
	case CodeBusy, CodeDeviceExternal, CodeDeviceInUse, CodeHubNameTaken, CodeHubVersion, CodeLeaseRequired, CodeLeaseExpired, CodeLeaseNotStarted,
		CodeForwardLimit:
		return http.StatusConflict
	case CodeDeviceNotFound, CodeDeviceNotAttached:
		return http.StatusNotFound
	case CodeHolderEnded:
		return http.StatusGone
	case CodeInterrupted:
		return 499
	case CodeInternal:
		return http.StatusInternalServerError
	case CodeUnsupported, CodeCapabilityUnavailable:
		return http.StatusNotImplemented
	}
	return http.StatusInternalServerError
}

// HeaderErrorCode repeats an error envelope's code as a response header, so
// a client can tell failures apart on an answer without a body: a HEAD
// (LEASE_REQUIRED, LEASE_EXPIRED and BUSY are all 409).
const HeaderErrorCode = "X-Maestro-Error-Code"

// CodeFromHeader returns the code an answer's HeaderErrorCode names, or ""
// when it names none this client knows.
func CodeFromHeader(h http.Header) Code {
	c := Code(h.Get(HeaderErrorCode))
	for _, k := range Codes {
		if c == k {
			return c
		}
	}
	return ""
}

// CodeFromHTTPStatus recovers a code from a status when a body has none.
func CodeFromHTTPStatus(status int) Code {
	switch status {
	case http.StatusUnprocessableEntity:
		return CodeCommandFailed
	case http.StatusBadRequest, http.StatusUnauthorized:
		return CodeUsage
	case http.StatusForbidden:
		return CodeForbidden
	case http.StatusServiceUnavailable:
		return CodeDaemonUnavailable
	case http.StatusBadGateway:
		return CodeDeviceError
	case http.StatusConflict:
		return CodeBusy
	case http.StatusNotFound:
		return CodeDeviceNotFound
	case http.StatusNotImplemented:
		return CodeUnsupported
	}
	return CodeInternal
}

// ErrorBody is the `error` object of every failure envelope.
type ErrorBody struct {
	Code    Code   `json:"code"`
	Message string `json:"message"`
	// Step is the description of the step that failed, when one did.
	Step string `json:"step,omitempty"`
	// Details carries structured context: artifact paths, the owning
	// daemon for DEVICE_IN_USE, the attached device list for USAGE, …
	Details map[string]any `json:"details,omitempty"`
}

// Error is the Go-side form of ErrorBody. Every failure the client returns
// is an *Error, so callers can switch on Code and exit with ExitCode.
type Error struct {
	ErrorBody
	// Cause is the underlying Go error, when any (not serialised).
	Cause error `json:"-"`
}

func (e *Error) Error() string {
	if e.Step != "" {
		return fmt.Sprintf("%s: %s (%s)", e.Step, e.Message, e.Code)
	}
	return fmt.Sprintf("%s (%s)", e.Message, e.Code)
}

// Unwrap exposes Cause to errors.Is/As.
func (e *Error) Unwrap() error { return e.Cause }

// ExitCode is the CLI exit status for the error.
func (e *Error) ExitCode() int { return e.Code.ExitCode() }

// HTTPStatus is the HTTP status for the error.
func (e *Error) HTTPStatus() int { return e.Code.HTTPStatus() }

// Errorf builds an *Error.
func Errorf(code Code, format string, args ...any) *Error {
	return &Error{ErrorBody: ErrorBody{Code: code, Message: fmt.Sprintf(format, args...)}}
}

// DriverStartError is a driver that did not start on its device, in all its
// attempts: nothing of the caller's, such as an app to install, was in the way.
// An attach's *Error carries it as its Cause.
type DriverStartError struct{ Err error }

func (e *DriverStartError) Error() string { return e.Err.Error() }

func (e *DriverStartError) Unwrap() error { return e.Err }

// WrapErr builds an *Error around err, keeping it as Cause. If err already
// is an *Error it is returned unchanged.
func WrapErr(code Code, err error) *Error {
	if err == nil {
		return nil
	}
	if de, ok := err.(*Error); ok {
		return de
	}
	return &Error{ErrorBody: ErrorBody{Code: code, Message: err.Error()}, Cause: err}
}

// WithDetails adds structured context and returns the same error.
// detail returns a string detail of e ("" and false when e is nil or has
// none).
func (e *Error) Detail(key string) (string, bool) {
	if e == nil {
		return "", false
	}
	v, ok := e.Details[key].(string)
	return v, ok
}

func (e *Error) WithDetails(kv ...any) *Error {
	if e.Details == nil {
		e.Details = map[string]any{}
	}
	for i := 0; i+1 < len(kv); i += 2 {
		if k, ok := kv[i].(string); ok {
			e.Details[k] = kv[i+1]
		}
	}
	return e
}

// Envelope is the common shape of every JSON response: `ok`, `exitCode`
// and, on failure, `error`. Success payloads embed it.
type Envelope struct {
	OK       bool       `json:"ok"`
	ExitCode int        `json:"exitCode"`
	Error    *ErrorBody `json:"error,omitempty"`
}

// FailureEnvelope builds the envelope for an error.
func FailureEnvelope(e *Error) Envelope {
	return Envelope{OK: false, ExitCode: e.ExitCode(), Error: &e.ErrorBody}
}

// StepResult is the response body for one executed step: the envelope plus
// the executor.StepOutcome fields. A failed optional step is ok:true with
// `error` still populated so callers can see what went wrong.
type StepResult struct {
	Envelope
	Device     string                   `json:"device"`
	Step       string                   `json:"step"`
	Type       string                   `json:"type"`
	Index      int                      `json:"index"`
	DurationMs int64                    `json:"durationMs"`
	Message    string                   `json:"message,omitempty"`
	Skipped    bool                     `json:"skipped,omitempty"`
	Optional   bool                     `json:"optional,omitempty"`
	Element    *core.ElementInfo        `json:"element,omitempty"`
	Data       any                      `json:"data,omitempty"`
	Artifacts  report.CommandArtifacts  `json:"artifacts"`
	SubSteps   []report.Command         `json:"subSteps,omitempty"`
	TestReport *executor.TestFlowReport `json:"testReport,omitempty"`
	ReportDir  string                   `json:"reportDir,omitempty"`
	// Outputs name the files a remote call's output fields wrote, as
	// paths under the report directory (outputs/<path>), fetched with
	// GET …/artifacts/{path}. Absent for local calls.
	Outputs []string `json:"outputs,omitempty"`
	// Warnings are notes the caller should see, such as a cloud session
	// that ends soon.
	Warnings []string `json:"warnings,omitempty"`
}

// wireSeparator is the host's path separator; tests set it to exercise a
// Windows hub.
var wireSeparator = string(filepath.Separator)

// wireArtifacts names report files with forward slashes on every host, so a
// Windows hub's references pass the client's artifact path checks.
func wireArtifacts(a report.CommandArtifacts) report.CommandArtifacts {
	if wireSeparator == "/" {
		return a
	}
	for _, p := range []*string{&a.ScreenshotBefore, &a.ScreenshotAfter, &a.ViewHierarchy, &a.StallWindow} {
		*p = strings.ReplaceAll(*p, wireSeparator, "/")
	}
	if a.StallScreens != nil {
		screens := make([]string, len(a.StallScreens))
		for i, s := range a.StallScreens {
			screens[i] = strings.ReplaceAll(s, wireSeparator, "/")
		}
		a.StallScreens = screens
	}
	return a
}

// wireCommands copies the report's command tree with wire artifact paths,
// leaving the hub's own report untouched.
func wireCommands(cs []report.Command) []report.Command {
	if cs == nil || wireSeparator == "/" {
		return cs
	}
	out := make([]report.Command, len(cs))
	for i, c := range cs {
		c.Artifacts = wireArtifacts(c.Artifacts)
		c.SubCommands = wireCommands(c.SubCommands)
		out[i] = c
	}
	return out
}

// ResultFromOutcome converts an executor outcome into the wire result.
func ResultFromOutcome(device, reportDir string, o *executor.StepOutcome) StepResult {
	artifacts := wireArtifacts(o.Artifacts)
	r := StepResult{
		Device:     device,
		Step:       o.Description,
		Type:       o.Type,
		Index:      o.Index,
		DurationMs: o.DurationMs,
		Message:    o.Message,
		Skipped:    o.Skipped,
		Optional:   o.Optional,
		Element:    o.Element,
		Data:       o.Data,
		Artifacts:  artifacts,
		SubSteps:   wireCommands(o.SubSteps),
		TestReport: o.TestReport,
		ReportDir:  reportDir,
		Outputs:    o.Outputs,
	}
	if o.Forbidden != nil {
		d := o.Forbidden
		details := map[string]any{"reason": d.Reason}
		for k, v := range map[string]string{"step": d.Step, "command": d.Command, "field": d.Field, "path": d.Path} {
			if v != "" {
				details[k] = v
			}
		}
		r.Error = &ErrorBody{Code: CodeForbidden, Message: d.Reason, Step: o.Description, Details: details}
	} else if o.Error != nil {
		body := &ErrorBody{Code: CodeCommandFailed, Message: o.Error.Message, Step: o.Description}
		if o.Panicked {
			body.Code = CodeDeviceError
		} else if o.Cancelled {
			body.Code = CodeInterrupted
		} else if o.Code != "" { // maestro-d: UNSUPPORTED or USAGE from the executor
			body.Code = Code(o.Code)
		}
		details := map[string]any{}
		if o.Error.Type != "" {
			details["errorType"] = o.Error.Type
		}
		if o.Error.Details != "" {
			details["errorDetails"] = o.Error.Details
		}
		if o.Error.Suggestion != "" {
			details["suggestion"] = o.Error.Suggestion
		}
		if artifacts.ScreenshotAfter != "" {
			details["screenshot"] = artifacts.ScreenshotAfter
		}
		if artifacts.ViewHierarchy != "" {
			details["hierarchy"] = artifacts.ViewHierarchy
		}
		// maestro-d: a timed-out browser command's evidence (executor/stall.go)
		if len(artifacts.StallScreens) > 0 {
			details["stallScreens"] = artifacts.StallScreens
		}
		if artifacts.StallWindow != "" {
			details["stallWindow"] = artifacts.StallWindow
		}
		if reportDir != "" {
			details["reportDir"] = reportDir
		}
		if len(details) > 0 {
			body.Details = details
		}
		r.Error = body
	}
	if o.Success {
		r.OK = true
		r.ExitCode = 0
	} else {
		r.OK = false
		r.ExitCode = r.Error.Code.ExitCode()
	}
	return r
}

// ForRemote rewrites the daemon's own report-directory paths in the
// result's messages to report-relative ones (outputs/<path>, as the
// result's outputs and the artifacts route name them), so a remote caller
// is told the file it can fetch rather than a path on the daemon's host.
func (r *StepResult) ForRemote(reportDir string) {
	if reportDir == "" {
		return
	}
	prefix := filepath.Clean(reportDir) + string(filepath.Separator)
	r.Message = strings.ReplaceAll(r.Message, prefix, "")
	if r.Error != nil {
		r.Error.Message = strings.ReplaceAll(r.Error.Message, prefix, "")
	}
}

// Err returns the result's failure as an *Error (nil when ok).
func (r *StepResult) Err() *Error {
	if r.OK || r.Error == nil {
		return nil
	}
	return &Error{ErrorBody: *r.Error}
}

// StepsResult is the response for a batch (`/steps`) or a flow (`/flows`).
type StepsResult struct {
	Envelope
	Device  string       `json:"device"`
	Results []StepResult `json:"results"`
	// Passed/Failed/Skipped count top-level steps.
	Passed  int `json:"passed"`
	Failed  int `json:"failed"`
	Skipped int `json:"skipped"`
	// Outputs collects every result's outputs.
	Outputs []string `json:"outputs,omitempty"`
}

// StepsResultFrom summarises a batch; the envelope reflects the first
// failure.
func StepsResultFrom(device string, results []StepResult) StepsResult {
	out := StepsResult{Envelope: Envelope{OK: true}, Device: device, Results: results}
	for i := range results {
		r := &results[i]
		out.Outputs = append(out.Outputs, r.Outputs...)
		switch {
		case r.Skipped:
			out.Skipped++
		case r.OK:
			out.Passed++
		default:
			out.Failed++
			if out.OK {
				out.OK = false
				out.ExitCode = r.ExitCode
				out.Error = r.Error
			}
		}
	}
	return out
}

// DeviceInfo describes one device the daemon knows about.
type DeviceInfo struct {
	// ID is the device's id; on a hub it is qualified, <localId>@<hub>.
	ID string `json:"id"`
	// Hub and LocalID, on a hub, split ID: the hub that owns the device
	// and the device's id on that hub's machine.
	Hub        string `json:"hub,omitempty"`
	LocalID    string `json:"localId,omitempty"`
	Platform   string `json:"platform"`       // android | ios | web | mock
	Kind       string `json:"kind,omitempty"` // device | emulator | simulator | tv
	Name       string `json:"name,omitempty"`
	Model      string `json:"model,omitempty"`      // hardware: "Pixel 8" (ro.product.model), "iPhone14,2"
	DeviceType string `json:"deviceType,omitempty"` // configured virtual hardware profile
	OSVersion  string `json:"osVersion,omitempty"`
	State      string `json:"state,omitempty"` // device | offline | Booted | Shutdown | …
	// Ready is whether a run could use the device now. A hub that prepares
	// its devices answers false while Prep's State is not ready.
	Ready bool `json:"ready"`
	// Fault is why a phone that is listed cannot be used, also an Android phone
	// that adb calls ready and whose shell hangs:
	// untrusted (somebody has to unlock it and trust the computer),
	// unreachable (it is attached and does not answer) or other. State has
	// the words.
	Fault phonestate.Fault `json:"fault,omitempty"`
	// Passcode is whether a phone that Mason's engine prepares has a
	// passcode, as it last read it: set, none or unknown.
	Passcode phonestate.Passcode `json:"passcode,omitempty"`
	// BootedBy is "daemon" for devices this daemon booted, "external" for
	// everything else.
	BootedBy string `json:"bootedBy,omitempty"`
	BootedAt string `json:"bootedAt,omitempty"`
	// Attached is true while the daemon holds a driver for the device.
	Attached bool `json:"attached"`
	// AttachReused is set on attach responses. A reused driver kept its original options.
	AttachReused *bool `json:"attachReused,omitempty"`
	// AttachedAt / AppID / AppVersion / AppBuild / Driver / ReportDir
	// describe the attachment.
	AttachedAt string `json:"attachedAt,omitempty"`
	AppID      string `json:"appId,omitempty"`
	AppVersion string `json:"appVersion,omitempty"`
	AppBuild   string `json:"appBuild,omitempty"`
	Driver     string `json:"driver,omitempty"`
	ReportDir  string `json:"reportDir,omitempty"`
	// Busy is true while a step is in flight.
	Busy bool `json:"busy,omitempty"`
	// Owner names the daemon that has the device attached, when it is not
	// this one (ps / DEVICE_IN_USE).
	Owner string `json:"owner,omitempty"`
	// CreatedBy is "maestro-d" for a simulator or AVD that `device create`
	// made (recorded in <home>/created.json); only those are deleted
	// without force.
	CreatedBy string `json:"createdBy,omitempty"`
	// Lease is the device's lease on a hub, when it is leased.
	Lease *DeviceLease `json:"lease,omitempty"`
	// Reservations, on a hub, are the device's reservations that have not
	// started, by start: holder and window, never the lease id.
	Reservations []DeviceLease `json:"reservations,omitempty"`
	// Available is true on a hub for a ready device that is neither leased
	// nor attached for a lease (an attachment no lease owns is detached by
	// the next grant).
	Available bool `json:"available,omitempty"`
	// Stale, in a mesh-wide listing, marks an entry of the last good listing
	// of a hub that did not answer this one (DevicesResult.Stale).
	Stale bool `json:"stale,omitempty"`
	// MaxSec, on a hub, is the longest lease window the device takes.
	MaxSec int `json:"maxSec,omitempty"`
	// Machine and Addresses, on a hub, name the machine the device is
	// attached to: its host name, and the owning hub's advertised address
	// plus the host's non-loopback IPs. A client compares them with its
	// own to find the devices on its own machine, whichever hub it asked.
	Machine   string   `json:"machine,omitempty"`
	Addresses []string `json:"addresses,omitempty"`
	// TrafficShaping is true when the device can be shaped now: its host
	// has both traffic-shaping calls configured for it in its config.json,
	// and, when those calls need the phone's Wi-Fi address (needsAddress:
	// a UDM conditioner's), the phone has one and is neither preparing nor
	// failed. TrafficShapingReason says why such a phone cannot be shaped.
	TrafficShaping       bool   `json:"trafficShaping,omitempty"`
	TrafficShapingReason string `json:"trafficShapingReason,omitempty"`
	// PortForward is true when the device's node can open a listener the
	// device reaches, so a lease may require portForward and carry
	// forwards (hubd/forward.go): a physical phone with a known Wi-Fi
	// IPv4, a simulator or emulator, a browser. PortForwardReason says why
	// it cannot: a cloud device, a TV, the computer device, a phone with no
	// known address. Set by the hub that owns the device; unlike
	// Capabilities, never operator-written.
	PortForward       bool   `json:"portForward,omitempty"`
	PortForwardReason string `json:"portForwardReason,omitempty"`
	// ForwardTargets are the kinds of target a forward toward the device
	// may name (ForwardTargetTCP and the rest), by the kind of device
	// alone: a phone with no known address has them too, with PortForward
	// false. ForwardTargetsReason says why there are none. Set as
	// PortForward is.
	ForwardTargets       []string `json:"forwardTargets,omitempty"`
	ForwardTargetsReason string   `json:"forwardTargetsReason,omitempty"`
	// Location is where the device is, relative to the caller's computer:
	// local, mesh or cloud. It is computed per request (location.go).
	Location string `json:"location,omitempty"`
	// Provider names the cloud provider that holds the device
	// ("devicefarm"); empty for every other device.
	Provider string `json:"provider,omitempty"`

	// The rest describe a cloud device (remote.go).
	// ProviderRef is the provider's session reference (a Device Farm
	// session ARN); DashboardURL its page in the provider's console.
	ProviderRef  string `json:"providerRef,omitempty"`
	DashboardURL string `json:"dashboardUrl,omitempty"`
	// ExpiresAt is when the provider ends the session (RFC 3339).
	ExpiresAt string `json:"expiresAt,omitempty"`
	// IdleReleaseSec is how long the device may go without a request
	// before it is released; IdleReleaseAt when that happens if none comes.
	IdleReleaseSec int    `json:"idleReleaseSec,omitempty"`
	IdleReleaseAt  string `json:"idleReleaseAt,omitempty"`
	// EndedReason says why a cloud device's session ended (state ended).
	EndedReason string `json:"endedReason,omitempty"`
	// DeviceMinutes is the device time a released session used.
	DeviceMinutes *cloudprov.DeviceMinutes `json:"deviceMinutes,omitempty"`
	FormFactor    string                   `json:"formFactor,omitempty"`
	Manufacturer  string                   `json:"manufacturer,omitempty"`
	// AppiumVersion is the Appium major version a cloud device's provider
	// runs ("2" or "3").
	AppiumVersion string `json:"appiumVersion,omitempty"`
	// Description is the free text the device's host gives it in its
	// config.json, if any.
	Description string `json:"description,omitempty"`
	// Capabilities is the JSON the device's host gives it in its
	// config.json (hubDevices[].capabilities), as written but for the
	// features its host adds to a physical phone or tablet
	// (devicefeatures.go). Every other hub passes it on unchanged.
	Capabilities json.RawMessage `json:"capabilities,omitempty"`
	// Prep and Address, on Mason's engine (Config.PrepareDevices), are a
	// shared physical phone's preparation and the Wi-Fi address read over
	// its debug connection (hubd/prepare.go). Address is the phone's own;
	// Addresses above name its host machine. Every other device has
	// neither, except a mock given them by MAESTRO_D_MOCK_DEVICE_PROPS.
	Prep    *DevicePrep    `json:"prep,omitempty"`
	Address *DeviceAddress `json:"address,omitempty"`
	// Features are a browser device's capabilities (browser.go): gpu,
	// videoDecode, hevc. Only browsers carry any.
	Features []string `json:"features,omitempty"`
}

// Preparation states (DevicePrep.State) and steps (DevicePrep.Step).
const (
	PrepPreparing = "preparing"
	PrepReady     = "ready"
	PrepFailed    = "failed"

	PrepStepWDA     = "webdriveragent"
	PrepStepAddress = "address"
	// PrepStepRestart is a phone being restarted, or one whose restart
	// failed; PrepStepConnection one that does not answer, which is prepared
	// once it does; PrepStepUnlock an Android phone that waits for its first
	// unlock since it booted.
	PrepStepRestart    = "restart"
	PrepStepConnection = "connection"
	PrepStepUnlock     = "unlock"
)

// StateRestarting is the DeviceInfo.State of a phone that is being
// restarted.
const StateRestarting = "restarting"

// DevicePrep is a prepared phone's state: preparing (Step names the step
// under way), failed (an iPhone whose WebDriverAgent did not work, or a phone
// whose restart did not bring it back; Reason says why) or ready (leasable; Reason says why it has no
// Address). RetryAt (RFC 3339) is the next attempt: the WebDriverAgent
// step of a failed iPhone, the preparation of another failed phone, the
// address read of a ready phone without one.
type DevicePrep struct {
	State   string `json:"state"`
	Step    string `json:"step,omitempty"`
	Reason  string `json:"reason,omitempty"`
	RetryAt string `json:"retryAt,omitempty"`
	// Since is when the device entered its state, RFC 3339: for preparing
	// and failed, when it stopped being ready (a retry that fails again
	// keeps it); for ready, when it became ready. Empty when the hub has
	// not seen the change (a state restored at start).
	Since string `json:"since,omitempty"`
	// Recovery is the healing under way: an iPhone's USB recovery after
	// its preparation failed on its destination, and the CoreDevice reset
	// of its machine; on every other iPhone of the machine, the reset
	// alone while the machine drains for it or runs it.
	Recovery *DeviceRecovery `json:"recovery,omitempty"`
	// NeedsHand is set while only a person can go on.
	NeedsHand *NeedsHand `json:"needsHand,omitempty"`
}

// NeedsHand is what a person must do at the phone, since when (RFC 3339).
type NeedsHand struct {
	Reason  string `json:"reason"` // NeedsPasscode or NeedsUnreachable
	Message string `json:"message"`
	Since   string `json:"since"`
}

// NeedsHand reasons: a phone that waits, or may wait, for its passcode, and one
// that does not answer and that no command, or not Mason by itself, restarts.
const (
	NeedsPasscode    = "passcode"
	NeedsUnreachable = "unreachable"
)

// DeviceRecovery is an iPhone's USB recovery (USBAttempts made so far in
// its episode, the last at LastUSBAttemptAt and the next no sooner than
// NextUSBAttemptAt, RFC 3339) and its machine's CoreDevice reset.
type DeviceRecovery struct {
	USBAttempts      int              `json:"usbAttempts,omitempty"`
	LastUSBAttemptAt string           `json:"lastUsbAttemptAt,omitempty"`
	NextUSBAttemptAt string           `json:"nextUsbAttemptAt,omitempty"`
	CoreDeviceReset  *CoreDeviceReset `json:"coreDeviceReset,omitempty"`
	// Restart is the phone's last restart, or the one that runs.
	Restart *PhoneRestart `json:"restart,omitempty"`
}

// PhoneRestart is a restart of a phone. Seen is what was seen of it, in
// order: sent, left, returned, prepared. Times are RFC 3339.
type PhoneRestart struct {
	// Count is how many restarts Mason made by itself since the phone last
	// worked for long enough; one that a person asked for is not counted.
	Count  int    `json:"count"`
	LastAt string `json:"lastAt"`
	NextAt string `json:"nextAt,omitempty"` // the next one Mason makes itself
	By     string `json:"by"`               // RestartByMason or RestartByPerson
	Why    string `json:"why,omitempty"`
	// Outcome is RestartOK, RestartFailed or RestartUnsure; absent while the
	// restart runs.
	Outcome string   `json:"outcome,omitempty"`
	Seen    []string `json:"seen,omitempty"`
}

// PhoneRestart's By and Outcome, and SeenPrepared, the last of its Seen
// (phonerestart has the others).
const (
	RestartByMason  = "mason"
	RestartByPerson = "person"

	RestartOK     = "ok"
	RestartFailed = "failed"
	RestartUnsure = "unsure"

	SeenPrepared = "prepared"
)

// RestartRequest is the body of POST /v1/devices/{id}/restart.
type RestartRequest struct {
	// AllowPasscode restarts a phone that has, or may have, a passcode,
	// which somebody must then enter on it.
	AllowPasscode bool `json:"allowPasscode,omitempty"`
}

// RestartStarted answers it: the phone as its restart begins, and Restart
// when the caller's lease had a session open.
type RestartStarted struct {
	DeviceResult
	Restart *RestartEffect `json:"restart,omitempty"`
}

// RestartEffect is what a restart did to its caller's lease.
type RestartEffect struct {
	// Reattach says a session was closed; the lease stays.
	Reattach bool `json:"reattach,omitempty"`
}

// RestartResult answers GET /v1/devices/{id}/restart.
type RestartResult struct {
	Envelope
	Restart RestartProgress `json:"restart"`
}

// RestartProgress is the restart that runs, or the last one: why it ended as
// it did, and what a person must still do.
type RestartProgress struct {
	Running   bool       `json:"running"`
	LastAt    string     `json:"lastAt"`
	By        string     `json:"by"`
	Seen      []string   `json:"seen"`
	Outcome   string     `json:"outcome,omitempty"`
	Reason    string     `json:"reason,omitempty"`
	NeedsHand *NeedsHand `json:"needsHand,omitempty"`
}

// HeldBy values: what holds a device, in a DEVICE_IN_USE refusal's
// details.heldBy. Only lease and reservation are a holder's; every other
// one is the hub's own work on the device, or another daemon's, and no
// lease holds the device then.
const (
	HeldByLease           = "lease"
	HeldByReservation     = "reservation"
	HeldByRelease         = "release"
	HeldByBoot            = "boot"
	HeldByDaemon          = "daemon"
	HeldByPreparation     = "preparation"
	HeldByProbe           = "probe-hold"
	HeldByUSBRecovery     = "usb-recovery"
	HeldByCoreDeviceReset = "coredevice-reset"
	HeldByRestart         = "restart"
)

// CoreDeviceReset states (CoreDeviceReset.State).
const (
	ResetWanted    = "wanted"
	ResetDraining  = "draining"
	ResetResetting = "resetting"
)

// CoreDeviceReset is a machine's restart of CoreDeviceService, wanted
// once an iPhone's third USB recovery attempt has not healed it and until
// every such iPhone is ready or gone, and while the machine's CoreDevice
// looks wedged: at least half of its Apple devices, and never fewer than
// 2, failed on their destination within 10 minutes (Wedge lists them,
// and the drain starts at DueAt). It is also wanted for an Apple device whose
// attach failed on its destination, until it has run, and for an iPhone on
// the network only whose preparation failed on its destination. State is wanted (it waits for the
// machine's Apple devices to be idle), draining (none was idle by DrainAt:
// new leases of them are refused until it runs, or until DrainEndsAt) or
// resetting. Devices are the Apple devices it is for; BlockedBy the Apple
// devices in use (leased, attached, booting, being torn down or another
// daemon's) that kept the last check from running it. Times are RFC 3339:
// WantedSince, DueAt (the earliest it may run: 30 minutes after the last,
// then 1 hour, 2 hours and 4 hours after each later one, until every
// device one ran for has worked since), DrainAt (the earliest the machine drains, if a lease,
// attach, boot, teardown or reservation keeps it off then, never the
// hub's own work; while draining, when it began; absent once every device
// it is for has drained the machine, or the machine has drained for 2 hours
// since DueAt), DrainEndsAt (while draining: when the drain gives up and
// the reset waits for an idle gap), and the last reset's LastResetAt, with
// LastResetError when it failed.
type CoreDeviceReset struct {
	State          string   `json:"state"`
	Devices        []string `json:"devices"`
	WantedSince    string   `json:"wantedSince"`
	DueAt          string   `json:"dueAt,omitempty"`
	DrainAt        string   `json:"drainAt,omitempty"`
	DrainEndsAt    string   `json:"drainEndsAt,omitempty"`
	BlockedBy      []string `json:"blockedBy,omitempty"`
	Wedge          []string `json:"wedge,omitempty"`
	LastResetAt    string   `json:"lastResetAt,omitempty"`
	LastResetError string   `json:"lastResetError,omitempty"`
}

// DeviceAddress is the IPv4 address a phone has on its Wi-Fi network,
// and on Android the MAC it uses there, read at ReadAt (RFC 3339) from
// Source: "wda" (WebDriverAgent's /status), "adb" or "mock".
type DeviceAddress struct {
	IPv4   string `json:"ipv4,omitempty"`
	MAC    string `json:"mac,omitempty"`
	Source string `json:"source"`
	ReadAt string `json:"readAt"`
}

// AttachConfig is the body of POST /v1/devices/{id}/attach: the subset of
// upstream's RunConfig that describes how to open a driver on one device,
// plus the flow-level settings the session applies. Field names are the
// camelCase forms of the CLI flags.
// ConfiguredWDA is a WebDriverAgent team and bundle id from a daemon's
// configuration (AttachConfig.ConfiguredWDA).
type ConfiguredWDA struct {
	TeamID   string
	BundleID string
}

type AttachConfig struct {
	Platform    string `json:"platform,omitempty"`
	Driver      string `json:"driver,omitempty"`
	AppFile     string `json:"appFile,omitempty"`
	AppID       string `json:"appId,omitempty"`
	URL         string `json:"url,omitempty"`
	TeamID      string `json:"teamId,omitempty"`
	WDABundleID string `json:"wdaBundleId,omitempty"`
	AppiumURL   string `json:"appiumUrl,omitempty"`
	// Env are session variables (-e KEY=VALUE).
	Env map[string]string `json:"env,omitempty"`
	// Artifacts: "on-failure" (default), "always", "never".
	Artifacts          string `json:"artifacts,omitempty"`
	NoAppInstall       bool   `json:"noAppInstall,omitempty"`
	NoDriverInstall    bool   `json:"noDriverInstall,omitempty"`
	DriverStartTimeout int    `json:"driverStartTimeout,omitempty"` // seconds
	WaitForIdleTimeout *int   `json:"waitForIdleTimeout,omitempty"` // ms
	ConditionTimeout   int    `json:"conditionTimeout,omitempty"`   // ms
	StepDelay          int    `json:"stepDelay,omitempty"`          // ms
	TypingFrequency    int    `json:"typingFrequency,omitempty"`
	CommandTimeout     int    `json:"commandTimeout,omitempty"` // ms
	// AlertMonitor enables the iOS system-alert monitor (default true).
	AlertMonitor *bool `json:"alertMonitor,omitempty"`
	// OutputDir overrides the report directory for this device. A caller
	// that names one owns it: the daemon never deletes it.
	OutputDir string `json:"outputDir,omitempty"`
	// DiscardReports deletes the daemon-owned report directory at detach.
	// Without it the directory stays, and the housekeeping sweep deletes it
	// once it has been idle for reportMaxAge.
	DiscardReports bool `json:"discardReports,omitempty"`
	// ReportDir is the report directory the daemon chose for this session,
	// set before the driver is made so a driver can write beside the
	// report (the Android trace). Never part of the wire format.
	ReportDir string `json:"-"`
	// ConfiguredWDA is the Apple team (and bundle id) the daemon's own
	// configuration signs WebDriverAgent with (Config.WDAFromConfig, Mason's
	// engine), set before the driver is made. It wins over TeamID and
	// WDABundleID. Never part of the wire format.
	ConfiguredWDA *ConfiguredWDA `json:"-"`
	// Maintenance marks the hub's own maintenance session (MaintenanceStatus):
	// no screen capture starts. Never read from a request body.
	Maintenance bool `json:"-"`
	// ImportEnv and PassEnv are the session's (SessionConfig): whether the
	// start URL's ${NAME} reads the daemon's whole environment, else only
	// PassEnv's names. The daemon sets them before the driver is made;
	// off, the zero value, a hub's. Never part of the wire format.
	ImportEnv bool     `json:"-"`
	PassEnv   []string `json:"-"`
	// StartURL, when set, is the start URL the driver opens in place of
	// AppID's own expansion: a remote caller's browser start URL, which
	// the hub expanded and checked (hubd checkBrowserAttach). AppID and
	// URL keep the caller's ${NAME} template, so the device record, its
	// persisted copy, every listing and the log hold no expanded value.
	// Never part of the wire format, never stored or listed.
	StartURL *string `json:"-"`
	// FlowDir is the base for relative paths in steps — the client's cwd.
	FlowDir string `json:"flowDir,omitempty"`
	// Extra holds driver-specific options the wiring may understand
	// (e.g. browser, headless, viewport for web).
	Extra map[string]any `json:"extra,omitempty"`
	// AI carries the caller's keys for assertWithAI and
	// assertNoDefectsWithAI. A daemon whose config.json has an ai block
	// uses its own keys instead. The keys stay in the session: they are
	// never stored, logged, echoed or forwarded to another hub.
	AI *AttachAI `json:"ai,omitempty"`
}

// AttachAI is the attach body's ai field.
type AttachAI struct {
	JevKey       string `json:"jevKey,omitempty"`
	AnthropicKey string `json:"anthropicKey,omitempty"`
}

// BootRequest is the body of POST /v1/devices.
type BootRequest struct {
	// Platform is ios or android. To boot, it may be left out: an avd:<name>
	// id means android, and a known simulator name or UDID means ios.
	Platform string `json:"platform,omitempty"`
	// Name is an AVD name (or avd:<name>), a simulator name, or a simulator
	// UDID.
	Name        string `json:"name"`
	BootTimeout int    `json:"bootTimeout,omitempty"` // seconds
	// Create, when set, creates the simulator or AVD first.
	Create *CreateSpec `json:"create,omitempty"`
	// Boot boots what Create made (default true). Ignored without Create.
	Boot *bool `json:"boot,omitempty"`
	// Hub, on a hub, names the hub whose machine boots or creates the
	// device (default: the one asked, or the suffix of a qualified Name).
	Hub string `json:"hub,omitempty"`
}

// CreateSpec describes a simulator (type, runtime) or an AVD (image,
// profile, dataSize, installImage, acceptLicenses) for `device create`.
type CreateSpec struct {
	// Name defaults to BootRequest.Name.
	Name    string `json:"name,omitempty"`
	Type    string `json:"type,omitempty"`
	Runtime string `json:"runtime,omitempty"`
	Image   string `json:"image,omitempty"`
	Profile string `json:"profile,omitempty"`
	// DataSize is the AVD's data partition (default 6G, at most 10G).
	DataSize       string `json:"dataSize,omitempty"`
	InstallImage   bool   `json:"installImage,omitempty"`
	AcceptLicenses bool   `json:"acceptLicenses,omitempty"`
	// Cloud, instead of the fields above, launches a cloud device
	// (direct mode: a plain daemon and a local caller only).
	Cloud *cloudprov.CloudSpec `json:"cloud,omitempty"`
}

// StopDeviceRequest is the body of DELETE /v1/devices/{id}.
type StopDeviceRequest struct {
	Force bool `json:"force,omitempty"`
	// Delete also deletes the simulator or AVD (`?delete=true`).
	Delete bool `json:"delete,omitempty"`
}

// StepsRequest is the body of POST /v1/devices/{dev}/steps.
type StepsRequest struct {
	// Steps are step objects in YAML data-model form ({"tapOn": "Login"}).
	Steps []any `json:"steps,omitempty"`
	// YAML is a YAML list of steps, used instead of Steps.
	YAML            string `json:"yaml,omitempty"`
	ContinueOnError bool   `json:"continueOnError,omitempty"`
	// Cwd resolves relative paths inside the steps (runFlow file, …).
	Cwd string `json:"cwd,omitempty"`
	// Bundle, used instead of Steps or YAML, is an uploaded flow bundle
	// whose root file is the step list; its relative references resolve
	// inside the bundle.
	Bundle *BundleManifest `json:"bundle,omitempty"`
}

// FlowRequest is the body of POST /v1/devices/{dev}/flows.
type FlowRequest struct {
	Test *executor.TestFlowOptions `json:"test,omitempty"`
	// DefaultAppID and DefaultURL are the suite's appId and url, inherited
	// by a child flow that has neither. DefaultAppID carries the url when
	// the suite has no appId, as before DefaultURL, so an older daemon
	// still runs a url-only suite; DefaultURL equal to it marks that case.
	DefaultAppID string            `json:"defaultAppId,omitempty"`
	DefaultURL   string            `json:"defaultUrl,omitempty"`
	File         string            `json:"file,omitempty"`
	YAML         string            `json:"yaml,omitempty"`
	Env          map[string]string `json:"env,omitempty"`
	Cwd          string            `json:"cwd,omitempty"`
	// Bundle, used instead of File or YAML, is an uploaded flow bundle;
	// its root file runs as the flow.
	Bundle *BundleManifest `json:"bundle,omitempty"`
}

// EvalRequest is the body of POST /v1/devices/{dev}/eval.
type EvalRequest struct {
	Script string `json:"script"`
}

// EvalResult is its response.
type EvalResult struct {
	Envelope
	Value any `json:"value"`
}

// VarsResult is the response of GET/PUT /v1/devices/{dev}/vars.
type VarsResult struct {
	Envelope
	Vars map[string]string `json:"vars"`
}

// DeviceResult wraps one device.
type DeviceResult struct {
	Envelope
	Device DeviceInfo `json:"device"`
}

// DevicesResult wraps a device list.
type DevicesResult struct {
	Envelope
	Devices []DeviceInfo `json:"devices"`
	// Unreachable, on a hub, names the peers whose devices are missing.
	Unreachable []UnreachablePeer `json:"unreachable,omitempty"`
	// Stale, on a hub, names the linked peers that did not answer and whose
	// devices are listed from their last good listing.
	Stale []StalePeer `json:"stale,omitempty"`
}

// DataResult wraps an arbitrary JSON payload (state, info, hierarchy).
type DataResult struct {
	Envelope
	Data any `json:"data"`
}

// StatusResult is GET /v1/status.
type StatusResult struct {
	Envelope
	Daemon  Info         `json:"daemon"`
	Devices []DeviceInfo `json:"devices"`
	// IdleShutdownAt is when the daemon will exit if nothing happens (RFC
	// 3339), empty when idle shutdown is disabled.
	IdleShutdownAt string `json:"idleShutdownAt,omitempty"`
	// Cloud lists the cloud providers this daemon launches devices on.
	Cloud []CloudStatus `json:"cloud,omitempty"`
}

// CloudStatus is one cloud provider a daemon or hub launches devices on.
type CloudStatus struct {
	Provider string `json:"provider"`
	// MaxDevices, on a hub, is how many cloud devices it holds at most
	// (--cloud-max-devices); 0 on a plain daemon, which has no cap.
	MaxDevices int `json:"maxDevices,omitempty"`
	// Held is how many of the provider's devices it holds now.
	Held int `json:"held"`
}

// Info is the content of daemon.json.
type Info struct {
	Name       string `json:"name"`
	PID        int    `json:"pid"`
	APIVersion string `json:"apiVersion"`
	Version    string `json:"version"`
	SocketPath string `json:"socketPath"`
	// FrontSocket is Mason's engine's front socket (listener.go).
	FrontSocket string   `json:"frontSocket,omitempty"`
	HTTPAddr    string   `json:"httpAddr,omitempty"`
	StartedAt   string   `json:"startedAt"`
	StartArgs   []string `json:"startArgs,omitempty"`
	RunDir      string   `json:"runDir"`
	ReportsDir  string   `json:"reportsDir"`
	// IdleTimeout is in seconds; 0 = never.
	IdleTimeout int `json:"idleTimeout"`
	// TLS is true when the TCP listener serves HTTPS.
	TLS bool `json:"tls,omitempty"`
	// Hub is the hub's name when the daemon is a hub (`hub start`): it has
	// leases, and every TCP caller is remote.
	Hub string `json:"hub,omitempty"`
}

// ConfigLocalOnlyMessage is the refusal at both the mesh and the hub handler.
const ConfigLocalOnlyMessage = "device config can be changed only on the hub's own machine, over its unix socket"

// Event is one entry on the /v1/events stream.
type Event struct {
	// PreviouslyShared records public visibility at an unshare transition.
	PreviouslyShared bool   `json:"-"`
	Seq              int64  `json:"seq"`
	Time             string `json:"time"`
	// Type: step | nestedStep | device.attached | device.detached |
	// device.booted | device.stopped | device.capture | daemon.shutdown |
	// lease.granted | lease.released | lease.expired | session.abandoned.
	// device.capture's Message is capturing, unavailable or lost, and Error
	// its reason. session.abandoned is a cloud session a launch gave up
	// before its device existed (a busy candidate, a failed or cancelled
	// launch): it carries Cloud and DeviceMinutes as device.released does,
	// but ends no device, since the launch may go on under the same device
	// id with another candidate.
	// lease.expired is a lease whose window ran out; every other end of a
	// lease (a release, its device stopped or deleted, its attach failing,
	// the hub stopping) is lease.released.
	Type       string `json:"type"`
	Device     string `json:"device,omitempty"`
	Depth      int    `json:"depth,omitempty"`
	Step       string `json:"step,omitempty"`
	Passed     bool   `json:"passed,omitempty"`
	DurationMs int64  `json:"durationMs,omitempty"`
	Error      string `json:"error,omitempty"`
	Reason     string `json:"reason,omitempty"`
	Message    string `json:"message,omitempty"`
	// LeaseStarted, on lease.released and lease.expired, marks the end of
	// a lease that had begun, not of a reservation that never did: a lease
	// on the device after it is the next holder's.
	LeaseStarted bool `json:"leaseStarted,omitempty"`
	// DeviceMinutes, on device.released and session.abandoned, is the
	// device time the cloud session used.
	DeviceMinutes *cloudprov.DeviceMinutes `json:"deviceMinutes,omitempty"`
	// Cloud, on a cloud device's device.created and device.released and on
	// session.abandoned, names its provider session, so a ledger can bill
	// it.
	Cloud *CloudEvent `json:"cloud,omitempty"`
}

// CloudEvent is the provider session behind a cloud device's event. A
// device.released for a session the daemon held carries every field; one
// for a session it never handed out (launch-failed, orphaned, the retried
// release of one, or session.abandoned) carries Provider, Account, Ref,
// Platform and StartedAt.
type CloudEvent struct {
	Provider string `json:"provider"`
	// Account is the account whose credentials launched the session
	// (CloudConfig.Account when the launch took its provider; Mason's
	// engine: the master's id of the AWS account), "" when none was set.
	Account string `json:"account,omitempty"`
	// Ref is the provider's session reference (a Device Farm ARN).
	Ref      string `json:"ref"`
	Model    string `json:"model,omitempty"`
	Platform string `json:"platform,omitempty"`
	// Holder is the lease holder (account:<id> or key:<id>).
	Holder string `json:"holder,omitempty"`
	// StartedAt is when the session started (RFC 3339), when known.
	StartedAt string `json:"startedAt,omitempty"`
	// ReleasePending marks the device.released of a release that failed
	// (a held device's, or a launch's that failed after the session
	// existed): the session still runs, and a later device.released
	// (message retried) for the same Ref carries its minutes.
	ReleasePending bool `json:"releasePending,omitempty"`
}
