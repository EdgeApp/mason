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
