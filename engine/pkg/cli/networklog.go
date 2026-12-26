package cli

// maestro-d: extra.networkLog, what a browser session's network log keeps.

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	cdpdriver "github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
)

// networkLogLimits are extra.networkLog's numbers. A remote caller may set
// them, so each range bounds what one session takes of its host's memory.
var networkLogLimits = []struct {
	key      string
	min, max int
	field    func(*cdpdriver.NetworkLogConfig) *int
}{
	{"maxEntries", 1, 100_000, func(c *cdpdriver.NetworkLogConfig) *int { return &c.MaxEntries }},
	{"maxBytes", 1 << 20, 128 << 20, func(c *cdpdriver.NetworkLogConfig) *int { return &c.MaxBytes }},
	{"maxPayloadBytes", 1 << 10, 1 << 20, func(c *cdpdriver.NetworkLogConfig) *int { return &c.MaxPayloadBytes }},
	{"maxBodyBytes", 1 << 10, 8 << 20, func(c *cdpdriver.NetworkLogConfig) *int { return &c.MaxBodyBytes }},
}

// parseNetworkLog reads extra.networkLog; what it leaves out is the
// driver's default.
func parseNetworkLog(v any) (cdpdriver.NetworkLogConfig, *daemon.Error) {
	var cfg cdpdriver.NetworkLogConfig
	if v == nil {
		return cfg, nil
	}
	bad := func(key, format string, args ...any) (cdpdriver.NetworkLogConfig, *daemon.Error) {
		field := "extra.networkLog"
		if key != "" {
			field += "." + key
		}
		return cdpdriver.NetworkLogConfig{}, daemon.Errorf(daemon.CodeUsage, "%s %s", field, fmt.Sprintf(format, args...)).WithDetails("field", field)
	}
	options, ok := v.(map[string]any)
	if !ok {
		return bad("", "must be an object")
	}
	known := []string{"bodies"}
	for _, l := range networkLogLimits {
		known = append(known, l.key)
	}
	for key := range options {
		if !slices.Contains(known, key) {
			return bad(key, "is not an option; the options are %s", strings.Join(known, ", "))
		}
	}
	if b, set := options["bodies"]; set {
		if cfg.Bodies, ok = b.(bool); !ok {
			return bad("bodies", "must be true or false")
		}
	}
	for _, l := range networkLogLimits {
		n, set := options[l.key]
		if !set {
			continue
		}
		f, ok := n.(float64)
		if !ok || f != math.Trunc(f) || f < float64(l.min) || f > float64(l.max) {
			return bad(l.key, "must be a whole number from %d to %d", l.min, l.max)
		}
		*l.field(&cfg) = int(f)
	}
	// One long body or payload must not push all else out of the log.
	half := cmp.Or(cfg.MaxBytes, cdpdriver.DefaultNetworkLogBytes) / 2
	if n := cmp.Or(cfg.MaxPayloadBytes, cdpdriver.DefaultNetworkLogPayload); n > half {
		return bad("maxPayloadBytes", "is %d; it must be at most half of maxBytes, %d", n, half)
	}
	if n := cmp.Or(cfg.MaxBodyBytes, cdpdriver.DefaultNetworkLogBody); cfg.Bodies && n > half {
		return bad("maxBodyBytes", "is %d; with bodies it must be at most half of maxBytes, %d", n, half)
	}
	return cfg, nil
}
