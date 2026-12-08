package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// TestE2E_HubDeviceShell drives the leased device shell through the binary
// over the CLI (`maestro-d shell`) and REST: on a hub without a lease, under
// another device's lease, outside the allowlist, with a command string, on
// a mock device (no shell), and on a plain daemon.
func TestE2E_HubDeviceShell(t *testing.T) {
	e := newE2E(t)
	home := filepath.Join(e.cwd, "shell-hub")
	writeSharedMocks(t, home, "mock-1", "mock-2")
	hubEnv := []string{daemon.EnvHome + "=" + home, "MAESTRO_D_MOCK_DEVICES=mock-1,mock-2"}
	r := e.runEnv(hubEnv, "maestro-d-hub", "start", "--name", "shell", "--no-mdns", "--listen", "127.0.0.1:0", "--token", "shell-token", "--peer-token", "shell-peer", "--json")
	var started struct{ Daemon daemon.Info }
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &started) != nil || started.Daemon.HTTPAddr == "" {
		t.Fatalf("hub start: %+v", r)
	}
	t.Cleanup(func() { e.runEnv(hubEnv, "maestro-d-hub", "stop") })
	addr := started.Daemon.HTTPAddr
	client := []string{"MAESTRO_D_TOKEN=shell-token"}
	cli := func(args ...string) result {
		t.Helper()
		r := e.runEnv(client, append(args, "--target-hub="+addr)...)
		t.Logf("$ maestro-d %s\n(exit %d)\n%s%s", strings.Join(args, " "), r.code, r.stdout, r.stderr)
		return r
	}
	rest := func(base, token, device, lease, body string) (int, daemon.ErrorBody) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, "http://"+base+"/v1/devices/"+device+"/shell", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		if lease != "" {
			req.Header.Set(daemon.HeaderLease, lease)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, _ := io.ReadAll(resp.Body)
		t.Logf("$ POST /v1/devices/%s/shell %s\nHTTP %d %s", device, body, resp.StatusCode, data)
		var env daemon.Envelope
		_ = json.Unmarshal(data, &env)
		if env.Error == nil {
			return resp.StatusCode, daemon.ErrorBody{}
		}
		return resp.StatusCode, *env.Error
	}
	wantCLI := func(r result, code daemon.Code, contains string) {
		t.Helper()
		if r.code != code.ExitCode() || !strings.Contains(r.stderr, contains) {
			t.Fatalf("want exit %d (%s) %q, got %d\n%s%s", code.ExitCode(), code, contains, r.code, r.stdout, r.stderr)
		}
	}
	wantREST := func(status int, got daemon.ErrorBody, code daemon.Code, contains string) {
		t.Helper()
		if status != code.HTTPStatus() || got.Code != code || !strings.Contains(got.Message, contains) {
			t.Fatalf("want %d %s %q, got %d %+v", code.HTTPStatus(), code, contains, status, got)
		}
	}
	pkgInfo := `{"query":"packageInfo","args":{"package":"com.example.app"}}`

	// No lease.
	wantCLI(cli("shell", "packageInfo", "com.example.app", "--device", "mock-1"), daemon.CodeLeaseRequired, "needs a lease")
	status, eb := rest(addr, "shell-token", "mock-1", "", pkgInfo)
	wantREST(status, eb, daemon.CodeLeaseRequired, "needs a lease")

	// Another device's lease.
	r = cli("lease", "--device", "mock-2", "--no-attach", "--json")
	var other daemon.LeaseResult
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &other) != nil {
		t.Fatalf("lease mock-2: %+v", r)
	}
	status, eb = rest(addr, "shell-token", "mock-1", other.Lease.ID, pkgInfo)
	wantREST(status, eb, daemon.CodeLeaseRequired, "is for device mock-2")

	// Under mock-1's lease.
	r = cli("lease", "--device", "mock-1", "--no-attach", "--json")
	var held daemon.LeaseResult
	if r.code != 0 || json.Unmarshal([]byte(r.stdout), &held) != nil {
		t.Fatalf("lease mock-1: %+v", r)
	}
	wantCLI(cli("shell", "rm", "--device", "mock-1"), daemon.CodeForbidden, "shell: rm is not on the read-only allowlist (allowed: packageInfo)")
	status, eb = rest(addr, "shell-token", "mock-1", held.Lease.ID, `{"query":"rm","args":{}}`)
	wantREST(status, eb, daemon.CodeForbidden, "is not on the read-only allowlist")
	status, eb = rest(addr, "shell-token", "mock-1", held.Lease.ID, `{"command":"pm clear com.example.app"}`)
	wantREST(status, eb, daemon.CodeForbidden, "a command string is refused")
	wantCLI(cli("shell", "packageInfo", "com.example.app; reboot", "--device", "mock-1"), daemon.CodeUsage, "is not valid")
	// A mock device has no device shell.
	wantCLI(cli("shell", "packageInfo", "com.example.app", "--device", "mock-1"), daemon.CodeUnsupported, "runs on android devices, and mock-1 is mock")
	status, eb = rest(addr, "shell-token", "mock-1", held.Lease.ID, pkgInfo)
	wantREST(status, eb, daemon.CodeUnsupported, "runs on android devices")
	wantCLI(cli("shell", "--device", "mock-1"), daemon.CodeUsage, "QUERY [ARG]")
	cli("release", "--all")

	// A plain daemon has no leases.
	plain := serveTCP(t, e, "plainshell", "plain-token")
	r = e.runEnv([]string{"MAESTRO_D_HUB=" + plain, "MAESTRO_D_TOKEN=plain-token"}, "shell", "packageInfo", "com.example.app", "--device", "mock-1")
	t.Logf("$ maestro-d shell packageInfo com.example.app --device mock-1 (plain daemon)\n(exit %d)\n%s%s", r.code, r.stdout, r.stderr)
	wantCLI(r, daemon.CodeLeaseRequired, "shell runs only on a leased device, and daemon plainshell is not a hub")
	status, eb = rest(plain, "plain-token", "mock-1", "", pkgInfo)
	wantREST(status, eb, daemon.CodeLeaseRequired, "is not a hub")
}
