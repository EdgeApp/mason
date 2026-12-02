package netshape

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// Values is one shape. Each number defaults to 0 (no cap, no loss, no
// latency, no jitter) and Direction to both, so a call always carries the
// whole shape.
type Values struct {
	Mbit      float64
	LossPct   float64
	LatencyMs float64
	JitterMs  float64
	Direction string
}

// ValueError is a shape value out of range: the step's fault, found
// before any call is made.
type ValueError struct{ Msg string }

func (e *ValueError) Error() string { return e.Msg }

// Validate checks the values a step gives. It is the one place the rules
// live: the step parser and the shaper both call it.
func (v Values) Validate() error {
	for _, f := range []struct {
		name string
		n    float64
	}{{"mbit", v.Mbit}, {"lossPct", v.LossPct}, {"latencyMs", v.LatencyMs}, {"jitterMs", v.JitterMs}} {
		if math.IsNaN(f.n) || math.IsInf(f.n, 0) || f.n < 0 {
			return &ValueError{Msg: fmt.Sprintf("%s must be a number >= 0, got %v", f.name, f.n)}
		}
	}
	if v.LossPct > 100 {
		return &ValueError{Msg: fmt.Sprintf("lossPct must be at most 100, got %v", v.LossPct)}
	}
	return ValidateDirection(v.Direction)
}

// ValidateDirection checks a direction; empty means both.
func ValidateDirection(d string) error {
	if d != "" && !isDirection(d) {
		return &ValueError{Msg: fmt.Sprintf("direction must be one of %s, got %q", strings.Join(Directions, ", "), d)}
	}
	return nil
}

// WithDefaults fills the one value whose default is not zero: an empty
// direction is both.
func (v Values) WithDefaults() Values {
	if v.Direction == "" {
		v.Direction = DirectionBoth
	}
	return v
}

var placeholder = regexp.MustCompile(`\$\{([^}]*)\}`)

// anyPlaceholder matches a value placeholder, ${name}, or a secret's,
// {{secret:NAME}}: one pass fills both, so a filled value is never read
// again as a placeholder.
var anyPlaceholder = regexp.MustCompile(`\$\{([^}]*)\}|\{\{secret:([^}]*)\}\}`)

var placeholders = map[string]bool{
	"mbit": true, "lossPct": true, "latencyMs": true, "jitterMs": true, "direction": true, "deviceId": true,
}

func checkPlaceholders(s string) error {
	for _, m := range placeholder.FindAllStringSubmatch(s, -1) {
		if !placeholders[m[1]] {
			return fmt.Errorf("unknown placeholder ${%s}; maestro-d fills ${mbit}, ${lossPct}, ${latencyMs}, ${jitterMs}, ${direction} and ${deviceId}", m[1])
		}
	}
	for _, m := range secretPlaceholder.FindAllStringSubmatch(s, -1) {
		if !secretName.MatchString(m[1]) {
			return fmt.Errorf("secret name %q in {{secret:…}} is not A-Z, 0-9 and _ starting with a letter", m[1])
		}
	}
	if strings.Count(s, secretOpen) != len(secretPlaceholder.FindAllString(s, -1)) {
		return errors.New("a {{secret: has no closing }}")
	}
	return nil
}

// Request is a call with its placeholders filled.
type Request struct {
	Method string
	URL    string
	// ShownURL is URL with each secret as [secret], for redactURL: what
	// a log line or an error may show.
	ShownURL           string
	Headers            map[string]string
	Body               []byte // nil when the call has none
	InsecureSkipVerify bool
}

// Fill substitutes values into a call. A reset passes zero Values, so its
// placeholders, if it uses any, take their defaults. A call that names a
// secret needs FillSecrets.
func Fill(c *Call, v Values, deviceID string) (*Request, error) {
	return FillSecrets(c, v, deviceID, nil)
}

// FillSecrets is Fill with the values of {{secret:NAME}} from secrets. A
// name it does not hold fails the call with a *SecretError.
func FillSecrets(c *Call, v Values, deviceID string, secrets map[string]string) (*Request, error) {
	typed := typedValues(c, v, deviceID)
	var missing error
	secret := func(name string) string {
		value, ok := secrets[name]
		if !ok && missing == nil {
			missing = &SecretError{Name: name}
		}
		return value
	}
	fill := func(s string, escape func(string) string, secret func(string) string) string {
		return anyPlaceholder.ReplaceAllStringFunc(s, func(m string) string {
			sm := anyPlaceholder.FindStringSubmatch(m)
			if strings.HasPrefix(m, secretOpen) {
				return escape(secret(sm[2]))
			}
			return escape(asText(typed[sm[1]]))
		})
	}
	text := func(s string) string { return fill(s, func(v string) string { return v }, secret) }
	// A value in the path is path-escaped and one in the query string
	// query-escaped, so a space reaches the shaper as a space either way.
	fillURL := func(secret func(string) string) string {
		path, query, hasQuery := strings.Cut(c.URL, "?")
		filled := fill(path, url.PathEscape, secret)
		if hasQuery {
			filled += "?" + fill(query, url.QueryEscape, secret)
		}
		return filled
	}
	req := &Request{Method: c.Method, URL: fillURL(secret), InsecureSkipVerify: c.InsecureSkipVerify}
	req.ShownURL = fillURL(func(string) string { return "[secret]" })
	if len(c.Headers) > 0 {
		req.Headers = make(map[string]string, len(c.Headers))
		for k, h := range c.Headers {
			req.Headers[k] = text(h)
		}
	}
	if c.Body != nil {
		body, err := json.Marshal(fillBody(c.Body, typed, secret, text))
		if err != nil {
			return nil, err
		}
		req.Body = body
	}
	if missing != nil {
		return nil, missing
	}
	return req, nil
}

func typedValues(c *Call, v Values, deviceID string) map[string]any {
	dir := v.WithDefaults().Direction
	if word, ok := c.DirectionValues[dir]; ok {
		dir = word
	}
	return map[string]any{
		"mbit": v.Mbit, "lossPct": v.LossPct, "latencyMs": v.LatencyMs, "jitterMs": v.JitterMs,
		"direction": dir, "deviceId": deviceID,
	}
}

// fillBody copies a JSON value with its placeholders filled. A string that
// is exactly one placeholder becomes the value with its own JSON type, so a
// shaper receives "mbit": 1.5 rather than "1.5"; a secret is a string.
func fillBody(v any, typed map[string]any, secret, text func(string) string) any {
	switch t := v.(type) {
	case string:
		if m := placeholder.FindStringSubmatch(t); m != nil && m[0] == t {
			return typed[m[1]]
		}
		if m := secretPlaceholder.FindStringSubmatch(t); m != nil && m[0] == t {
			return secret(m[1])
		}
		return text(t)
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, e := range t {
			out[k] = fillBody(e, typed, secret, text)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = fillBody(e, typed, secret, text)
		}
		return out
	}
	return v
}

func asText(v any) string {
	if f, ok := v.(float64); ok {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	return fmt.Sprint(v)
}
