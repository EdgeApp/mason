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
