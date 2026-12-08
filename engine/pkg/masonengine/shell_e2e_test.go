package masonengine

// End to end: the built mason-engine binary's front socket admits the
// leased device shell only under the caller's own lease, and audits it.

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestE2E_MasonEngineShell(t *testing.T) {
	e := newServeE2E(t)
	e.start("--audit-dir", filepath.Join(e.dir, "audit"))
	now := time.Now().Unix()
	sign := func(sub string) string {
		return SignPrincipal(e.key, daemon.Principal{Sub: sub, Role: "developer",
			Perms: []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}, Node: "scratch", IssuedAt: now, Expires: now + 120})
	}
	holder, other := sign("key:7"), sign("key:8")
	query := map[string]any{"query": "packageInfo", "args": map[string]any{"package": "com.example.app"}}
	path := "/v1/devices/mock-1@scratch/shell"
	errOf := func(body map[string]any) (string, string) {
		eb, _ := body["error"].(map[string]any)
		code, _ := eb["code"].(string)
		msg, _ := eb["message"].(string)
		return code, msg
	}

	// No lease.
	code, body := e.call(e.frontSocket(), "POST", path, holder, query)
	if c, _ := errOf(body); code != 409 || c != string(daemon.CodeLeaseRequired) {
		t.Fatalf("no lease: %d %v", code, body)
	}
	code, body = e.call(e.frontSocket(), "POST", "/v1/leases", holder, map[string]any{"device": "mock-1", "holder": "shell e2e"})
	lease, _ := body["lease"].(map[string]any)
	id, _ := lease["id"].(string)
	if code != 200 || id == "" {
		t.Fatalf("lease: %d %v", code, body)
	}
	// Another principal sending the holder's lease.
	code, body = e.callLease(e.frontSocket(), "POST", path, other, id, query)
	if c, msg := errOf(body); code != 403 || c != string(daemon.CodeForbidden) || msg != "lease "+strings.TrimSuffix(id, "@scratch")+" is held by key:7" {
		t.Fatalf("other principal: %d %v", code, body)
	}
	// The holder: the route runs, and a mock device has no shell.
	code, body = e.callLease(e.frontSocket(), "POST", path, holder, id, query)
	if c, msg := errOf(body); code != daemon.CodeUnsupported.HTTPStatus() || c != string(daemon.CodeUnsupported) || !strings.Contains(msg, "runs on android devices") {
		t.Fatalf("holder: %d %v", code, body)
	}
	code, body = e.callLease(e.frontSocket(), "POST", path, holder, id, map[string]any{"command": "id"})
	if c, _ := errOf(body); code != 403 || c != string(daemon.CodeForbidden) {
		t.Fatalf("command: %d %v", code, body)
	}
	if code, body := e.callLease(e.frontSocket(), "DELETE", "/v1/leases/"+id, holder, id, nil); code != 200 {
		t.Fatalf("release: %d %v", code, body)
	}
	_, _, raw := e.auditGet(0)
	var page struct {
		Records []map[string]any `json:"records"`
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, r := range page.Records {
		names = append(names, r["kind"].(string)+":"+r["name"].(string)+":"+r["result"].(string))
	}
	want := "lease:lease.refused:refused,lease:lease.acquire:ok,lease:lease.refused:refused,command:shell:packageInfo:failed,command:shell:refused,lease:lease.release:ok"
	if strings.Join(names, ",") != want {
		t.Errorf("records: %v", names)
	}
}
