package cli

import (
	"context"
	"errors"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	cdpdriver "github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
)

// S8: extra.networkLog's defaults, ranges and refusals.
func TestParseNetworkLog(t *testing.T) {
	if cfg, e := parseNetworkLog(nil); e != nil || cfg != (cdpdriver.NetworkLogConfig{}) {
		t.Errorf("none: %+v %v", cfg, e)
	}
	all := map[string]any{"bodies": true, "maxEntries": 5.0, "maxBytes": float64(2 << 20), "maxPayloadBytes": 2048.0, "maxBodyBytes": 4096.0}
	want := cdpdriver.NetworkLogConfig{Bodies: true, MaxEntries: 5, MaxBytes: 2 << 20, MaxPayloadBytes: 2048, MaxBodyBytes: 4096}
	if cfg, e := parseNetworkLog(all); e != nil || cfg != want {
		t.Errorf("all: %+v %v", cfg, e)
	}
	for _, l := range networkLogLimits {
		for v, ok := range map[any]bool{
			float64(l.min): true, float64(l.max): true, float64(l.min - 1): false, float64(l.max + 1): false,
			float64(l.min) + 0.5: false, "10": false, true: false,
		} {
			cfg, e := parseNetworkLog(map[string]any{l.key: v})
			if (e == nil) != ok {
				t.Errorf("%s: %v: %v", l.key, v, e)
			}
			if ok && float64(*l.field(&cfg)) != v {
				t.Errorf("%s: %v read as %d", l.key, v, *l.field(&cfg))
			}
			if !ok && (e.Code != daemon.CodeUsage || e.Details["field"] != "extra.networkLog."+l.key) {
				t.Errorf("%s: %v: %+v", l.key, v, e)
			}
		}
	}
	for field, v := range map[string]any{
		"extra.networkLog":        "yes",
		"extra.networkLog.body":   map[string]any{"body": true},
		"extra.networkLog.bodies": map[string]any{"bodies": "yes"},
	} {
		if _, e := parseNetworkLog(v); e == nil || e.Code != daemon.CodeUsage || e.Details["field"] != field {
			t.Errorf("%v: %+v", v, e)
		}
	}
	// A body or payload fits in half of maxBytes, the defaults included.
	const mb = float64(1 << 20)
	for _, c := range []struct {
		options map[string]any
		field   string // refused, "" when not
	}{
		{map[string]any{"maxBytes": mb}, ""}, // no bodies, so their limit says nothing
		{map[string]any{"maxBytes": mb, "maxBodyBytes": 8 * mb}, ""},
		{map[string]any{"maxBytes": mb, "bodies": true}, "maxBodyBytes"},
		{map[string]any{"maxBytes": 2*mb - 1, "bodies": true}, "maxBodyBytes"},
		{map[string]any{"maxBytes": 2 * mb, "bodies": true}, ""},
		{map[string]any{"maxBytes": mb, "bodies": true, "maxBodyBytes": mb / 2}, ""},
		{map[string]any{"maxBytes": mb, "bodies": true, "maxBodyBytes": mb/2 + 1}, "maxBodyBytes"},
		{map[string]any{"maxBytes": mb, "maxPayloadBytes": mb / 2}, ""},
		{map[string]any{"maxBytes": mb, "maxPayloadBytes": mb/2 + 1}, "maxPayloadBytes"},
		{map[string]any{"bodies": true, "maxBodyBytes": 8 * mb, "maxPayloadBytes": mb}, ""},
	} {
		_, e := parseNetworkLog(c.options)
		if c.field == "" {
			if e != nil {
				t.Errorf("%v: %v", c.options, e)
			}
		} else if e == nil || e.Code != daemon.CodeUsage || e.Details["field"] != "extra.networkLog."+c.field {
			t.Errorf("%v: %+v", c.options, e)
		}
	}
	// It is refused before a browser starts, and reaches the driver.
	_, _, _, err := daemonNewDriver(context.Background(), "web", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"networkLog": 1.0, "browser": "/does/not/exist"}})
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodeUsage {
		t.Errorf("a bad option: %v", err)
	}
	if got := buildWebDriverConfig(&RunConfig{NetworkLog: want}).NetworkLog; got != want {
		t.Errorf("the driver gets %+v", got)
	}
}
