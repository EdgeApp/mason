package masonengine

// End to end: the built mason-engine binary records, reduces named secrets and
// typed text to their length, spools, and continues its sequence after a
// restart.

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// auditGet is GET /v1/audit?after=<after> on the admin socket.
func (e *serveE2E) auditGet(after uint64) (status int, contentType string, body []byte) {
	e.t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", e.adminSocket())
	}}}
	res, err := c.Get("http://engine/v1/audit?after=" + strconv.FormatUint(after, 10))
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ = io.ReadAll(res.Body)
	return res.StatusCode, res.Header.Get("Content-Type"), body
}

func (e *serveE2E) signed(label string) string {
	now := time.Now().Unix()
	return SignPrincipal(e.key, daemon.Principal{Sub: "key:7", Role: "developer",
		Perms: []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}, Node: "scratch",
		IssuedAt: now, Expires: now + 120, Addr: "192.0.2.10", Label: label})
}

func TestE2E_MasonEngineAudit(t *testing.T) {
	e := newServeE2E(t)
	auditDir := filepath.Join(e.dir, "audit")
	if out, _, code := e.run("serve", "--help"); code != 0 || !strings.Contains(out, "--audit-dir") {
		t.Fatalf("serve --help: %d %s", code, out)
	}
	s := e.start("--audit-dir", auditDir)
	p := e.signed("e2e")
	code, body := e.call(e.frontSocket(), "POST", "/v1/leases", p, map[string]any{"device": "mock-1", "holder": "e2e-lease"})
	lease, _ := body["lease"].(map[string]any)
	id, _ := lease["id"].(string)
	if code != 200 || id == "" {
		t.Fatalf("lease: %d %v", code, body)
	}
	if code, body := e.callLease(e.frontSocket(), "POST", "/v1/devices/mock-1@scratch/attach", p, id, map[string]any{"platform": "mock"}); code != 200 {
		t.Logf("attach: %d %v", code, body)
	}
	if code, body := e.callLease(e.frontSocket(), "POST", "/v1/devices/mock-1@scratch/commands/inputText", p, id, map[string]any{"text": "e2e-typed-text"}); code != 200 {
		t.Fatalf("inputText: %d %v", code, body)
	}
	for _, key := range []string{"😀", "enter"} {
		if code, body := e.callLease(e.frontSocket(), "POST", "/v1/devices/mock-1@scratch/commands/pressKey", p, id, map[string]any{"key": key}); code != 200 {
			t.Fatalf("pressKey %s: %d %v", key, code, body)
		}
	}
	yaml := "appId: com.example\nenv:\n  API_HOST: e2e-host.example\n  API_TOKEN: e2e-secret-token\n  USER_EMAIL: e2e-ada@host.example\n---\n" +
		"- inputText: ${API_TOKEN}\n- inputText: ${USER_EMAIL}\n- back\n"
	if code, body := e.callLease(e.frontSocket(), "POST", "/v1/devices/mock-1@scratch/flows", p, id, map[string]any{"yaml": yaml}); code != 200 {
		t.Fatalf("flow: %d %v", code, body)
	}
	if code, body := e.callLease(e.frontSocket(), "DELETE", "/v1/leases/"+id, p, id, nil); code != 200 {
		t.Fatalf("release: %d %v", code, body)
	}
	status, ct, raw := e.auditGet(0)
	if status != 200 || ct != daemon.AuditContentType {
		t.Fatalf("audit: %d %q %s", status, ct, raw)
	}
	var page struct {
		Records []map[string]any `json:"records"`
		Last    uint64           `json:"last"`
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, r := range page.Records {
		names = append(names, r["kind"].(string)+":"+r["name"].(string))
	}
	want := "lease:lease.acquire,command:inputText,command:pressKey,command:pressKey,step:inputText,step:inputText,step:back,flow:inline.yaml,lease:lease.release"
	if strings.Join(names, ",") != want {
		t.Errorf("records in order: %v", names)
	}
	var args []string
	for _, r := range page.Records {
		if r["kind"] != "lease" {
			data, _ := json.Marshal(r["argsRedacted"])
			args = append(args, string(data))
		}
	}
	wantArgs := []string{`{"text":{"redacted":14}}`, `{"key":{"redacted":1}}`, `{"key":"enter"}`,
		`{"text":{"redacted":12}}`, `{"text":{"redacted":13}}`, `{}`,
		`{"appId":"com.example","env":{"API_HOST":"e2e-host.example","API_TOKEN":{"redacted":16},"USER_EMAIL":{"redacted":20}},"source":"inline"}`}
	if strings.Join(args, "\n") != strings.Join(wantArgs, "\n") {
		t.Errorf("args\n%s\nwant\n%s", strings.Join(args, "\n"), strings.Join(wantArgs, "\n"))
	}
	files, err := os.ReadDir(auditDir)
	if err != nil || len(files) == 0 {
		t.Fatalf("the spool: %v %v", files, err)
	}
	for _, f := range files {
		data, _ := os.ReadFile(filepath.Join(auditDir, f.Name()))
		for _, typed := range []string{"e2e-typed-text", "😀", "e2e-secret-token", "e2e-ada@host.example"} {
			if strings.Contains(string(data), typed) || strings.Contains(string(raw), typed) {
				t.Errorf("%s or the answer holds %s", f.Name(), typed)
			}
		}
	}
	if code, body := e.call(e.frontSocket(), "GET", "/v1/audit", p, nil); code != 403 {
		t.Errorf("front audit: %d %v", code, body)
	}
	if code, body := e.call(e.adminSocket(), "POST", "/v1/audit/ack", "", map[string]any{"seq": page.Last}); code != 200 || body["ok"] != true {
		t.Fatalf("ack: %d %v", code, body)
	}

	// Restart: seq continues after the last.
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	s.waitExit(t, 15*time.Second)
	e.start("--audit-dir", auditDir)
	p = e.signed("e2e")
	code, body = e.call(e.frontSocket(), "POST", "/v1/leases", p, map[string]any{"device": "mock-2", "holder": "e2e-again"})
	if code != 200 {
		t.Fatalf("lease after restart: %d %v", code, body)
	}
	_, _, raw = e.auditGet(page.Last)
	var after struct {
		Records []map[string]any `json:"records"`
	}
	if err := json.Unmarshal(raw, &after); err != nil || len(after.Records) == 0 {
		t.Fatalf("after restart: %s %v", raw, err)
	}
	if seq := uint64(after.Records[0]["seq"].(float64)); seq != page.Last+1 {
		t.Errorf("seq after restart %d, last before %d", seq, page.Last)
	}
	firstID, _ := page.Records[0]["id"].(string)
	nextID, _ := after.Records[0]["id"].(string)
	if prefix, _, _ := strings.Cut(firstID, ":"); !strings.HasPrefix(nextID, prefix+":") {
		t.Errorf("spool id changed: %q then %q", firstID, nextID)
	}
}
