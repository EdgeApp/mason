package cli

import (
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestBuildWebDriverConfig_ExpandsFlowHeaderBeforeNavigate(t *testing.T) {
	const appURL = "http://127.0.0.1:3000"

	parsed, err := flow.Parse(
		[]byte("url: ${BASE_URL}\n---\n- launchApp\n"),
		"flow.yaml",
	)
	if err != nil {
		t.Fatalf("parse flow: %v", err)
	}

	cfg := &RunConfig{
		AppID: parsed.Config.EffectiveAppID(),
		Env:   map[string]string{"BASE_URL": appURL},
	}

	got := buildWebDriverConfig(cfg)
	if got.URL != appURL {
		t.Fatalf("browser navigate URL = %q, want %q", got.URL, appURL)
	}
}

func TestParseWindowSize(t *testing.T) {
	tests := []struct {
		name  string
		in    string
		wantW int
		wantH int
	}{
		{"empty falls back", "", 0, 0},
		{"lowercase x", "390x844", 390, 844},
		{"uppercase X", "1024X768", 1024, 768},
		{"surrounding space", " 800x600 ", 800, 600},
		{"space around separator", "800 x 600", 800, 600},
		// A wrong separator is a typo, not a reason to fail the run — the
		// driver's 1280x800 default is a sane place to land.
		{"wrong separator", "390*844", 0, 0},
		{"missing height", "390x", 0, 0},
		{"non-numeric", "wide x tall", 0, 0},
		{"three parts", "1x2x3", 0, 0},
		// CDP reads a zero-width override as "no override", which would leave
		// the viewport wherever the browser opened — fall back instead.
		{"zero width", "0x500", 0, 0},
		{"negative", "-100x500", 0, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			w, h := parseWindowSize(tt.in)
			if w != tt.wantW || h != tt.wantH {
				t.Errorf("parseWindowSize(%q) = %d, %d; want %d, %d", tt.in, w, h, tt.wantW, tt.wantH)
			}
		})
	}
}

func TestBuildWebDriverConfig_StallTimeout(t *testing.T) {
	if got := buildWebDriverConfig(&RunConfig{StallTimeout: 15 * time.Second}).StallTimeout; got != 15*time.Second {
		t.Errorf("StallTimeout = %s", got)
	}
	if got := buildWebDriverConfig(&RunConfig{}).StallTimeout; got != 0 {
		t.Errorf("unset StallTimeout = %s", got)
	}
}

// 7.harness-review.1: a hub's attach (ImportEnv off) expands the start
// URL with the caller's env and the --pass-env names only, never the
// hub's own environment; a daemon that imports its environment, and
// `test`, keep reading all of it.
func TestBuildWebDriverConfig_HubAttachReadsNoHostEnv(t *testing.T) {
	t.Setenv("MASON_TEST_HOST_ONLY", "host-only-value")
	t.Setenv("MASON_TEST_PASSED", "passed-value")
	const appID = "https://example.test/?t=${MASON_TEST_HOST_ONLY}&p=${MASON_TEST_PASSED}"
	hub := daemon.AttachConfig{Platform: "web", Driver: "cdp", AppID: appID, PassEnv: []string{"MASON_TEST_PASSED"}}
	if got := buildWebDriverConfig(attachToRunConfig("browser-gpu-1", hub)).URL; got != "https://example.test/?t=&p=passed-value" {
		t.Fatalf("hub attach URL = %q", got)
	}
	// The caller's own env still expands: a portable ${BASE_URL}.
	hub = daemon.AttachConfig{Platform: "web", AppID: "${BASE_URL}", Env: map[string]string{"BASE_URL": "https://example.test/app"}}
	if got := buildWebDriverConfig(attachToRunConfig("browser-gpu-1", hub)).URL; got != "https://example.test/app" {
		t.Fatalf("caller env URL = %q", got)
	}
	local := daemon.AttachConfig{Platform: "web", AppID: appID, ImportEnv: true}
	if got := buildWebDriverConfig(attachToRunConfig("web-1", local)).URL; got != "https://example.test/?t=host-only-value&p=passed-value" {
		t.Fatalf("local attach URL = %q", got)
	}
	if got := buildWebDriverConfig(&RunConfig{AppID: appID}).URL; got != "https://example.test/?t=host-only-value&p=passed-value" {
		t.Fatalf("test run URL = %q", got)
	}
	// sec-data.1: a hub's StartURL, already expanded and checked, is
	// opened as it is; the template in AppID is not expanded again.
	checked := "https://example.test/checked"
	hub = daemon.AttachConfig{Platform: "web", AppID: "${BASE_URL}", Env: map[string]string{"BASE_URL": "https://other.test/"}, StartURL: &checked}
	if got := buildWebDriverConfig(attachToRunConfig("browser-gpu-1", hub)).URL; got != checked {
		t.Fatalf("hub StartURL = %q", got)
	}
	empty := ""
	hub = daemon.AttachConfig{Platform: "web", AppID: "${BASE_URL}", Env: map[string]string{"BASE_URL": "https://other.test/"}, StartURL: &empty}
	if got := buildWebDriverConfig(attachToRunConfig("browser-gpu-1", hub)).URL; got != "" {
		t.Fatalf("an empty hub StartURL = %q", got)
	}
}
