package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	cdpdriver "github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
)

// U21: --feature (repeatable) fills select.features for lease and
// reserve; alone it is a selector, and beside --device it is refused.
func TestFeatureFlag(t *testing.T) {
	for _, tc := range []struct {
		name  string
		flags []dflag
		run   func(context.Context, *daemonOpts, []string) error
	}{
		{"lease", leaseFlags, runLease},
		{"reserve", reserveFlags, runReserve},
	} {
		o, _, err := parseDaemonArgs([]string{"--feature", "gpu", "--feature", "hevc"}, tc.flags, nil)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(o.lease.sel.Features, []string{"gpu", "hevc"}) || o.lease.sel.IsZero() {
			t.Fatalf("%s: selector %+v", tc.name, o.lease.sel)
		}
		o, _, err = parseDaemonArgs([]string{"--device", "browser-gpu-1", "--feature", "gpu"}, tc.flags, nil)
		if err != nil {
			t.Fatal(err)
		}
		err = tc.run(context.Background(), o, nil)
		if !isCode(err, daemon.CodeUsage) || !strings.Contains(err.Error(), "not both") || !strings.Contains(err.Error(), "--feature") {
			t.Fatalf("%s --device with --feature: %v", tc.name, err)
		}
		o, _, err = parseDaemonArgs(nil, tc.flags, nil)
		if err != nil {
			t.Fatal(err)
		}
		err = tc.run(context.Background(), o, nil)
		if !isCode(err, daemon.CodeUsage) || !strings.Contains(err.Error(), "--feature") {
			t.Fatalf("%s with nothing: %v", tc.name, err)
		}
		// A feature no browser offers is refused, naming the valid ones.
		_, _, err = parseDaemonArgs([]string{"--feature", "HEVC"}, tc.flags, nil)
		if !isCode(err, daemon.CodeUsage) || !strings.Contains(err.Error(), "videoDecode") {
			t.Fatalf("%s --feature HEVC: %v", tc.name, err)
		}
	}
}

// --feature alone goes to the hub as platform web, so a hub from before
// features, which drops them, answers not found rather than lease a phone;
// with --platform the platform is the caller's.
func TestFeatureFlagSendsPlatformWeb(t *testing.T) {
	s, _ := leaseHub(t)
	var mu sync.Mutex
	var sent []daemon.LeaseSelector
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && (r.URL.Path == "/v1/leases" || r.URL.Path == "/v1/reservations") {
			body, _ := io.ReadAll(r.Body)
			var req struct {
				Select *daemon.LeaseSelector `json:"select"`
			}
			_ = json.Unmarshal(body, &req)
			if req.Select != nil {
				mu.Lock()
				sent = append(sent, *req.Select)
				mu.Unlock()
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		s.TCPHandler().ServeHTTP(w, r)
	}))
	t.Cleanup(hs.Close)
	for _, tc := range []struct {
		name  string
		args  []string
		run   func(context.Context, *daemonOpts, []string) error
		flags []dflag
		want  string
	}{
		{"lease", []string{"--feature", "gpu"}, runLease, leaseFlags, "web"},
		{"reserve", []string{"--feature", "gpu", "--start-at", "1h"}, runReserve, reserveFlags, "web"},
		{"lease --platform", []string{"--feature", "gpu", "--platform", "android"}, runLease, leaseFlags, "android"},
	} {
		o, _, err := parseDaemonArgs(tc.args, tc.flags, nil)
		if err != nil {
			t.Fatal(err)
		}
		o.Target, o.Token = hs.URL, "t"
		mu.Lock()
		before := len(sent)
		mu.Unlock()
		if err := tc.run(context.Background(), o, nil); !isCode(err, daemon.CodeDeviceNotFound) {
			t.Fatalf("%s: %v", tc.name, err)
		}
		mu.Lock()
		got := sent[before:]
		mu.Unlock()
		if len(got) != 1 || got[0].Platform != tc.want || !reflect.DeepEqual(got[0].Features, []string{"gpu"}) {
			t.Fatalf("%s sent %+v", tc.name, got)
		}
	}
}

// U20: extra.gpu and extra.gpuBackend reach the cdp driver's config; a web
// attach without them launches as before.
func TestAttachToRunConfigGPU(t *testing.T) {
	rc := attachToRunConfig("browser-gpu-1", daemon.AttachConfig{Platform: "web", Extra: map[string]any{
		"gpu": "on", "gpuBackend": []any{"--use-angle=vulkan", "--enable-features=Vulkan", 3}}})
	cfg := buildWebDriverConfig(rc)
	if cfg.GPU != cdpdriver.GPUOn || !reflect.DeepEqual(cfg.GPUBackend, []string{"--use-angle=vulkan", "--enable-features=Vulkan"}) {
		t.Fatalf("gpu on: %+v", cfg)
	}
	rc = attachToRunConfig("browser-generic-1", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"gpu": "OFF", "gpuBackend": []string{"--x"}}})
	if cfg := buildWebDriverConfig(rc); cfg.GPU != cdpdriver.GPUOff || !reflect.DeepEqual(cfg.GPUBackend, []string{"--x"}) {
		t.Fatalf("gpu off: %+v", cfg)
	}
	for _, extra := range []map[string]any{nil, {"gpu": "maybe"}, {"gpu": 1}} {
		rc = attachToRunConfig("web", daemon.AttachConfig{Platform: "web", Extra: extra})
		if cfg := buildWebDriverConfig(rc); cfg.GPU != cdpdriver.GPUDefault || cfg.GPUBackend != nil {
			t.Fatalf("%v: %+v", extra, cfg)
		}
	}
}

// extra.webOnly, which a hub sets for a remote caller's browser device,
// reaches the cdp driver's config; without it the driver is not web-only.
func TestAttachToRunConfigWebOnly(t *testing.T) {
	rc := attachToRunConfig("browser-gpu-1", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"webOnly": true}})
	if cfg := buildWebDriverConfig(rc); !cfg.WebOnly {
		t.Fatalf("webOnly: %+v", cfg)
	}
	rc = attachToRunConfig("web", daemon.AttachConfig{Platform: "web"})
	if cfg := buildWebDriverConfig(rc); cfg.WebOnly {
		t.Fatalf("no webOnly: %+v", cfg)
	}
}
