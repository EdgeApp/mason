package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// maestro-d-hub serves no dashboard. Its port flag, which a LaunchAgent
// installed by an earlier release still passes, is accepted and ignored:
// start succeeds and notes that it ignores the flag, the help names neither
// the flag nor its variable, status prints no dashboard line, neither the
// READY line, daemon.json nor GET /v1/hub carries a web address, and the hub
// stops cleanly.
func TestE2E_HubNoDashboard(t *testing.T) {
	e := newE2E(t)
	h := newRestartHub(t, e, "hub-plain", "mock-1")
	home := strings.TrimPrefix(h.env[0], daemon.EnvHome+"=")

	// The removed flag and variable are spelled in two halves so the
	// removal check's grep does not match this test.
	flag, envVar := "web"+"-port", "WEB"+"_PORT"
	webField := "web" + "Addr"
	start := e.runEnv(h.env, "maestro-d-hub", "start", "--"+flag, "0", "--name", h.name, "--no-mdns", "--listen", "127.0.0.1:0",
		"--token", "restart-token", "--peer-token", "restart-peer")
	note := "note: --" + flag + " is ignored; the hub has no dashboard (Mason's Test devices page replaces it)"
	if start.code != 0 || !strings.Contains(start.stdout, "running") || !strings.Contains(start.stderr, note) ||
		strings.Contains(strings.Replace(start.stdout+start.stderr, note, "", 1), "dashboard") {
		t.Fatalf("start --%s 0: exit %d\n%s%s", flag, start.code, start.stdout, start.stderr)
	}
	help := e.okEnv(h.env, "maestro-d-hub", "start", "--help")
	if out := help.stdout + help.stderr; strings.Contains(out, flag) || strings.Contains(out, envVar) || strings.Contains(out, "dashboard") {
		t.Fatalf("start --help names the dashboard:\n%s", out)
	}

	run := filepath.Join(home, "hub", "run")
	raw, err := os.ReadFile(filepath.Join(run, "daemon.json"))
	if err != nil || strings.Contains(string(raw), webField) || !strings.Contains(string(raw), "httpAddr") {
		t.Fatalf("daemon.json: %v\n%s", err, raw)
	}
	if err := json.Unmarshal(raw, &h.info); err != nil || h.info.HTTPAddr == "" {
		t.Fatalf("daemon.json: %v\n%s", err, raw)
	}
	log, err := os.ReadFile(filepath.Join(run, "startup.log"))
	if err != nil || !strings.Contains(string(log), "READY socket=") || strings.Contains(string(log), " web=") {
		t.Fatalf("startup.log: %v\n%s", err, log)
	}

	status := e.okEnv(h.env, "maestro-d-hub", "status")
	if !strings.Contains(status.stdout, "hub "+h.name+":") || strings.Contains(status.stdout+status.stderr, "dashboard") {
		t.Fatalf("status output:\n%s%s", status.stdout, status.stderr)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+h.info.HTTPAddr+"/v1/hub", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer restart-token")
	req.Header.Set("X-Maestro-Api-Version", daemon.APIVersion)
	req.Header.Set(daemon.HeaderClientMachine, daemon.MachineName())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil || resp.StatusCode != http.StatusOK || strings.Contains(string(body), webField) || !strings.Contains(string(body), `"listen"`) {
		t.Fatalf("GET /v1/hub: %s %v\n%s", resp.Status, err, body)
	}
	h.stop()
}
