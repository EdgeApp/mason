package flow

// maestro-d: reading the browser session's network log.

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// NetworkLogTypes lists the entry types getNetworkLog's types takes.
var NetworkLogTypes = []string{"request", "response", "failed", "webSocket"}

// maxSeq is the highest since: the largest whole number JSON carries exactly.
const maxSeq = 1<<53 - 1

// GetNetworkLogStep answers the browser session's network log as data {entries, nextSeq, dropped, more?}: every request, response, failure and WebSocket event of its tabs, frames and workers, oldest first. nextSeq is the since that reads on from here; dropped counts entries the log no longer holds. One read answers at most 8 MB, then more is true. entries: false answers a mark: nextSeq one past the newest entry, and no entries. The entries hold credentials as sent. The browser (cdp) only; other drivers answer UNSUPPORTED.
type GetNetworkLogStep struct {
	BaseStep `yaml:",inline"`
	Since    string   `yaml:"since"`   // The first seq to answer (default the oldest kept)
	URL      string   `yaml:"url"`     // Only entries whose URL matches, as mockNetwork's url does
	Types    []string `yaml:"types"`   // Only these entry types: request, response, failed, webSocket
	Entries  *bool    `yaml:"entries"` // false answers only nextSeq, to read or wait from later; takes no since, url or types
	Output   string   `yaml:"output"`  // Variable that receives the data as JSON
}

// Describe names the filter.
func (s *GetNetworkLogStep) Describe() string {
	if s.URL != "" {
		return "getNetworkLog: " + s.URL
	}
	return "getNetworkLog"
}

// MarkOnly reports whether the step asks only for the log's position.
func (s *GetNetworkLogStep) MarkOnly() bool { return s.Entries != nil && !*s.Entries }

// ClearNetworkLogStep empties the browser session's network log and answers {nextSeq}, the seq the next entry gets. The browser (cdp) only; other drivers answer UNSUPPORTED.
type ClearNetworkLogStep struct {
	BaseStep `yaml:",inline"`
}

// holdsVariable reports whether v names a variable, as ${NAME} or $NAME, that
// is still to be expanded: its check then waits until it is.
func holdsVariable(v string, expanded bool) bool {
	return !expanded && strings.Contains(v, "$")
}

// ValidateGetNetworkLog checks the step's fields and writes since as plain
// digits. The parser leaves a field that holds a variable alone; expanded says
// the variables are expanded, and then no field may hold one.
func ValidateGetNetworkLog(s *GetNetworkLogStep, expanded bool) error {
	if s.MarkOnly() && (s.Since != "" || s.URL != "" || len(s.Types) > 0) {
		return fmt.Errorf("getNetworkLog with entries: false takes no since, url or types")
	}
	if err := checkFilter("getNetworkLog", "url", s.URL); err != nil {
		return err
	}
	for _, t := range s.Types {
		if !holdsVariable(t, expanded) && !slices.Contains(NetworkLogTypes, t) {
			return fmt.Errorf("getNetworkLog types must be of %s, got %q", strings.Join(NetworkLogTypes, ", "), t)
		}
	}
	since, err := normalizeSince(s.Since, expanded)
	if err != nil {
		return fmt.Errorf("getNetworkLog %w", err)
	}
	s.Since = since
	return nil
}

// checkFilter refuses a field that is blank but not empty, as the executor's
// expandFilter leaves one with a variable that gives nothing to match by.
func checkFilter(step, field, v string) error {
	if v != "" && strings.TrimSpace(v) == "" {
		return fmt.Errorf("%s %s is blank, or a variable in it is not set, blank or only asterisks", step, field)
	}
	return nil
}

func checkURLAndMethod(step, url, method string) error {
	if err := checkFilter(step, "url", url); err != nil {
		return err
	}
	return checkFilter(step, "method", method)
}

// normalizeSince reads a seq in digits or in the exponent form BuildStep
// gives a JSON number from 1,000,000 up, and answers it in digits.
func normalizeSince(v string, expanded bool) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" || holdsVariable(v, expanded) {
		return v, nil
	}
	bad := fmt.Errorf("since must be a whole number from 0 to %d, got %q", int64(maxSeq), v)
	if strings.Trim(v, "0123456789.eE+") != "" {
		return "", bad
	}
	n, err := strconv.ParseFloat(v, 64)
	if err != nil || n > maxSeq || n != float64(int64(n)) {
		return "", bad
	}
	return strconv.FormatInt(int64(n), 10), nil
}

// ParseSince is a validated since as a number; "" is 0.
func ParseSince(v string) int64 {
	n, _ := strconv.ParseInt(v, 10, 64)
	return n
}

// Outcomes waitForResponse waits for.
const (
	OutcomeResponse = "response"
	OutcomeFailed   = "failed"
	OutcomeAny      = "any"
)

// DefaultNetworkWaitMs is how long the network waits run when the step names no timeout, and DefaultNetworkIdleMs how long waitForNetworkIdle's quiet time is.
const (
	DefaultNetworkWaitMs = 30000
	DefaultNetworkIdleMs = 500
)

// WaitForResponseStep waits for the response to a request of the current browser tab, its frames and workers, and answers {request, response}, or {request, failed}, as getNetworkLog's entries. With since, the request must be at or after it, so one already answered counts; without, any response that arrives after the step starts. A request that fails, also after its headers came, does not satisfy outcome response: the step waits on for a retry, and names the failures when it times out (default 30000 ms). The entries hold credentials as sent. The browser (cdp) only; other drivers answer UNSUPPORTED.
type WaitForResponseStep struct {
	BaseStep `yaml:",inline"`
	URL      string `yaml:"url"`     // The request's URL pattern, as mockNetwork's url
	Method   string `yaml:"method"`  // Only this HTTP method
	Since    string `yaml:"since"`   // The first seq the request may have (getNetworkLog's nextSeq)
	Outcome  string `yaml:"outcome"` // response (the default), failed, or any
	Body     bool   `yaml:"body"`    // Wait for the response to end, and answer its body; needs the attach's extra.networkLog.bodies
	Output   string `yaml:"output"`  // Variable that receives the data as JSON
}

// Describe names the pattern.
func (s *WaitForResponseStep) Describe() string { return "waitForResponse: " + s.URL }

// EffectiveTimeoutMs is how long the step waits.
func (s *WaitForResponseStep) EffectiveTimeoutMs() int { return networkWaitMs(s.TimeoutMs) }

// WaitForNetworkIdleStep waits until the current browser tab, its frames and workers have had at most maxInflight requests running for idleMs, counted from the start of the step, and answers {idleMs, inflight, nextSeq}. WebSockets and event streams do not count. It fails at the timeout (default 30000 ms), naming the requests still running. The browser (cdp) only; other drivers answer UNSUPPORTED.
type WaitForNetworkIdleStep struct {
	BaseStep    `yaml:",inline"`
	IdleMs      *int     `yaml:"idleMs"`      // How long the network must be quiet, in ms (default 500); less than the timeout
	MaxInflight int      `yaml:"maxInflight"` // How many requests may still run (default 0)
	Ignore      []string `yaml:"ignore"`      // URL patterns of requests that do not count
	Output      string   `yaml:"output"`      // Variable that receives the data as JSON
}

// Describe names the step.
func (s *WaitForNetworkIdleStep) Describe() string { return "waitForNetworkIdle" }

// EffectiveTimeoutMs is how long the step waits.
func (s *WaitForNetworkIdleStep) EffectiveTimeoutMs() int { return networkWaitMs(s.TimeoutMs) }

// EffectiveIdleMs is how long the network must be quiet.
func (s *WaitForNetworkIdleStep) EffectiveIdleMs() int {
	if s.IdleMs != nil {
		return *s.IdleMs
	}
	return DefaultNetworkIdleMs
}

func networkWaitMs(timeout int) int {
	if timeout > 0 {
		return timeout
	}
	return DefaultNetworkWaitMs
}

// ValidateWaitForRequest checks the fields of a step with since and writes
// since as plain digits; expanded is as ValidateGetNetworkLog's.
func ValidateWaitForRequest(s *WaitForRequestStep, expanded bool) error {
	if s.Since != "" {
		if err := checkURLAndMethod("waitForRequest", s.URL, s.Method); err != nil {
			return err
		}
	}
	since, err := normalizeSince(s.Since, expanded)
	if err != nil {
		return fmt.Errorf("waitForRequest %w", err)
	}
	s.Since = since
	return nil
}

// ValidateWaitForResponse checks the step's fields and writes since as
// plain digits; expanded is as ValidateGetNetworkLog's.
func ValidateWaitForResponse(s *WaitForResponseStep, expanded bool) error {
	if s.URL == "" {
		return fmt.Errorf("waitForResponse needs a url")
	}
	if err := checkURLAndMethod("waitForResponse", s.URL, s.Method); err != nil {
		return err
	}
	switch s.Outcome {
	case "", OutcomeResponse, OutcomeFailed, OutcomeAny:
	default:
		if !holdsVariable(s.Outcome, expanded) {
			return fmt.Errorf("waitForResponse outcome must be response, failed or any, got %q", s.Outcome)
		}
	}
	since, err := normalizeSince(s.Since, expanded)
	if err != nil {
		return fmt.Errorf("waitForResponse %w", err)
	}
	s.Since = since
	return nil
}

// ValidateWaitForNetworkIdle checks the step's patterns and numbers. The quiet
// time counts from the step's start, so it must end before the timeout.
func ValidateWaitForNetworkIdle(s *WaitForNetworkIdleStep) error {
	for _, p := range s.Ignore {
		if err := checkFilter("waitForNetworkIdle", "ignore", p); err != nil {
			return err
		}
	}
	if s.EffectiveIdleMs() < 0 {
		return fmt.Errorf("waitForNetworkIdle idleMs must be 0 or more, got %d", *s.IdleMs)
	}
	if s.MaxInflight < 0 {
		return fmt.Errorf("waitForNetworkIdle maxInflight must be 0 or more, got %d", s.MaxInflight)
	}
	if idle, timeout := s.EffectiveIdleMs(), s.EffectiveTimeoutMs(); idle >= timeout {
		return fmt.Errorf("waitForNetworkIdle idleMs (%d; default %d) must be less than its timeout (%d; default %d)", idle, DefaultNetworkIdleMs, timeout, DefaultNetworkWaitMs)
	}
	return nil
}

// ---- holding requests ----

// How many requests a hold takes, or a release settles.
const (
	HoldOne = "1"
	HoldAll = "all"
)

// What releaseNetwork does with the requests it settles.
const (
	ReleaseContinue = "continue"
	ReleaseFulfill  = "fulfill"
	ReleaseFail     = "fail"
)

// DefaultHoldTimeoutMs is how long a request is held when the step names no holdTimeoutMs, and MaxHoldTimeoutMs the longest it may be.
const (
	DefaultHoldTimeoutMs = 60_000
	MaxHoldTimeoutMs     = 600_000
)

// NetworkErrorReasons lists the errors releaseNetwork's reason takes: Chrome's Network.ErrorReason.
var NetworkErrorReasons = []string{"Failed", "Aborted", "TimedOut", "AccessDenied", "ConnectionClosed", "ConnectionReset",
	"ConnectionRefused", "ConnectionAborted", "ConnectionFailed", "NameNotResolved", "InternetDisconnected",
	"AddressUnreachable", "BlockedByClient", "BlockedByResponse"}

// HoldNetworkStep holds the requests of the current browser tab, its frames and dedicated workers that match url and method: each waits, unsent, until releaseNetwork settles it. A request held for holdTimeoutMs goes on by itself, and none is left held by clearNetworkMocks or the end of the session. Of two holds that match a request the older takes it; a hold comes before blockNetwork and mockNetwork, which then meet a request that goes on. A WebSocket cannot be held. The browser (cdp) only; other drivers answer UNSUPPORTED.
type HoldNetworkStep struct {
	BaseStep      `yaml:",inline"`
	Name          string `yaml:"name"`          // The name waitForHeldRequest and releaseNetwork use
	URL           string `yaml:"url"`           // The request's URL pattern, as mockNetwork's url
	Method        string `yaml:"method"`        // Only this HTTP method; a CORS preflight is held only for OPTIONS
	Count         string `yaml:"count"`         // 1 (the default) holds one request, all every one until releaseNetwork
	HoldTimeoutMs *int   `yaml:"holdTimeoutMs"` // How long a request is held at most, in ms: 1 to 600000 (default 60000)
}

// Describe names the hold.
func (s *HoldNetworkStep) Describe() string { return "holdNetwork: " + s.Name }

// EffectiveHoldTimeoutMs is how long a request is held at most.
func (s *HoldNetworkStep) EffectiveHoldTimeoutMs() int {
	if s.HoldTimeoutMs != nil {
		return *s.HoldTimeoutMs
	}
	return DefaultHoldTimeoutMs
}

// WaitForHeldRequestStep waits until the hold has a request, and answers {url, method, headers, postData, postDataTruncated} of the oldest one it has now, or the one index names. It changes nothing, so it can be repeated. It fails at the timeout (default 30000 ms), and at once when the hold has ended. The data holds credentials as sent. The browser (cdp) only; other drivers answer UNSUPPORTED.
type WaitForHeldRequestStep struct {
	BaseStep `yaml:",inline"`
	Name     string `yaml:"name"`   // The hold's name
	Index    int    `yaml:"index"`  // Which of the requests held now, 0 (the default) being the oldest
	Output   string `yaml:"output"` // Variable that receives the data as JSON
}

// Describe names the hold.
func (s *WaitForHeldRequestStep) Describe() string { return "waitForHeldRequest: " + s.Name }

// EffectiveTimeoutMs is how long the step waits.
func (s *WaitForHeldRequestStep) EffectiveTimeoutMs() int { return networkWaitMs(s.TimeoutMs) }

// ReleaseNetworkStep settles the requests a hold has now, and answers {released}, how many it settled: continue sends them on, fulfill answers them with response, fail fails them with reason. With count all, the default, the hold ends too. It fails when the hold has no request, and says why. The browser (cdp) only; other drivers answer UNSUPPORTED.
type ReleaseNetworkStep struct {
	BaseStep `yaml:",inline"`
	Name     string               `yaml:"name"`     // The hold's name
	Action   string               `yaml:"action"`   // continue (the default), fulfill or fail
	Count    string               `yaml:"count"`    // all (the default), or 1 for the oldest request
	Response *NetworkResponseSpec `yaml:"response"` // With fulfill: the answer {status, headers, body}; status 200 to 599 (default 200)
	Reason   string               `yaml:"reason"`   // With fail: Chrome's Network.ErrorReason, such as ConnectionRefused (default Failed)
}

// Describe names the hold.
func (s *ReleaseNetworkStep) Describe() string { return "releaseNetwork: " + s.Name }

// All reports whether the step settles all that the hold has.
func (s *ReleaseNetworkStep) All() bool { return s.Count != HoldOne }

// NetworkResponseSpec is an answer given in the server's place.
type NetworkResponseSpec struct {
	Status  *int              `yaml:"status"`
	Headers map[string]string `yaml:"headers"`
	Body    string            `yaml:"body"`
}

// Mock is the answer as mockNetwork has it. A nil r is an empty 200.
func (r *NetworkResponseSpec) Mock() MockResponseSpec {
	if r == nil {
		return MockResponseSpec{}
	}
	m := MockResponseSpec{Headers: r.Headers, Body: r.Body}
	if r.Status != nil {
		m.Status = *r.Status
	}
	return m
}

func checkHoldName(step, name string) error {
	if name == "" {
		return fmt.Errorf("%s needs a name", step)
	}
	return checkFilter(step, "name", name)
}

// checkOneOf refuses a value that is none of allowed. "" is the default.
func checkOneOf(step, field, v string, allowed []string, expanded bool) error {
	if v == "" || holdsVariable(v, expanded) || slices.Contains(allowed, v) {
		return nil
	}
	return fmt.Errorf("%s %s must be %s or %s, got %q", step, field,
		strings.Join(allowed[:len(allowed)-1], ", "), allowed[len(allowed)-1], v)
}

// ValidateHoldNetwork checks the step's fields; expanded is as
// ValidateGetNetworkLog's.
func ValidateHoldNetwork(s *HoldNetworkStep, expanded bool) error {
	if err := checkHoldName("holdNetwork", s.Name); err != nil {
		return err
	}
	if s.URL == "" {
		return fmt.Errorf("holdNetwork needs a url")
	}
	if err := checkURLAndMethod("holdNetwork", s.URL, s.Method); err != nil {
		return err
	}
	if scheme, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(s.URL)), ":"); scheme == "ws" || scheme == "wss" {
		return fmt.Errorf("holdNetwork cannot hold a WebSocket: the browser does not pause its handshake")
	}
	if err := checkOneOf("holdNetwork", "count", s.Count, []string{HoldOne, HoldAll}, expanded); err != nil {
		return err
	}
	if ms := s.EffectiveHoldTimeoutMs(); ms < 1 || ms > MaxHoldTimeoutMs {
		return fmt.Errorf("holdNetwork holdTimeoutMs must be from 1 to %d, got %d", MaxHoldTimeoutMs, ms)
	}
	return nil
}

// ValidateWaitForHeldRequest checks the step's fields.
func ValidateWaitForHeldRequest(s *WaitForHeldRequestStep) error {
	if err := checkHoldName("waitForHeldRequest", s.Name); err != nil {
		return err
	}
	if s.Index < 0 {
		return fmt.Errorf("waitForHeldRequest index must be 0 or more, got %d", s.Index)
	}
	return nil
}

// ValidateReleaseNetwork checks the step's fields; expanded is as
// ValidateGetNetworkLog's. No error names a header or a value of one.
func ValidateReleaseNetwork(s *ReleaseNetworkStep, expanded bool) error {
	const step = "releaseNetwork"
	if err := checkHoldName(step, s.Name); err != nil {
		return err
	}
	if err := checkOneOf(step, "action", s.Action, []string{ReleaseContinue, ReleaseFulfill, ReleaseFail}, expanded); err != nil {
		return err
	}
	if err := checkOneOf(step, "count", s.Count, []string{HoldOne, HoldAll}, expanded); err != nil {
		return err
	}
	if err := checkOneOf(step, "reason", s.Reason, NetworkErrorReasons, expanded); err != nil {
		return err
	}
	if !holdsVariable(s.Action, expanded) {
		if s.Response != nil && s.Action != ReleaseFulfill {
			return fmt.Errorf("%s takes a response only with action: fulfill", step)
		}
		if s.Reason != "" && s.Action != ReleaseFail {
			return fmt.Errorf("%s takes a reason only with action: fail", step)
		}
	}
	if s.Response == nil {
		return nil
	}
	if status := s.Response.Status; status != nil && (*status < 200 || *status > 599) {
		return fmt.Errorf("%s response status must be from 200 to 599, got %d", step, *status)
	}
	for name, value := range s.Response.Headers {
		if !isHTTPToken(name) {
			return fmt.Errorf("%s response has a header whose name is not an HTTP token", step)
		}
		if strings.ContainsAny(value, "\r\n\x00") {
			return fmt.Errorf("%s response has a header whose value holds a line break or a NUL", step)
		}
	}
	return nil
}

// isHTTPToken reports whether s can be a header's name (RFC 9110).
func isHTTPToken(s string) bool {
	for _, c := range s {
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && !strings.ContainsRune("!#$%&'*+-.^_`|~", c) {
			return false
		}
	}
	return s != ""
}
