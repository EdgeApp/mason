package hub

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// A call the owner does not have: a node on Mason 2.17 or earlier names no
// version (this harness's daemons name none), so the entry node names the
// owner; a later owner names itself. Every other answer is relayed as it is.
func TestCluster_MissingCallNamesTheOwner(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"), withMasonVersion("2.13.2"))
	c := startClusterHub(t, ca, "c", testDevices("c-"), func(_ *Config, d *daemon.Config, _ *Mesh) { d.MasonVersion = "2.18.0" })
	linkAll(t, a, b, c)
	waitLinked(t, a.testHub, "b")
	waitLinked(t, a.testHub, "c")
	who := principalHeader("key:1", daemon.TestDevicePerms...)
	ask := func(device string, hdr ...string) (int, string) {
		code, body := a.front(t, "POST", "/v1/devices/"+device+"/example", who, map[string]any{}, hdr...)
		return code, string(body)
	}
	const client = "; the client is mason 2.11.1"
	// A hello without a version: the peer list's is named.
	nameless := &Link{peer: "b"}
	a.mesh.mu.Lock()
	a.mesh.peers["b"].version = "2.12.0"
	a.mesh.mu.Unlock()
	for peer, note := range map[string]string{"b": " (node b runs Mason 2.12.0)", "nobody": ""} {
		nameless.peer = peer
		out, err := io.ReadAll(a.mesh.nameOwner(httptest.NewRequest("GET", "/", nil), nameless, strings.NewReader(`{"error":"no route for GET /v1/x"}`)))
		if want := `{"error":"no route for GET /v1/x` + note + `"}`; err != nil || string(out) != want {
			t.Errorf("%s: %s %v", peer, out, err)
		}
	}
	for _, x := range []struct{ device, note string }{
		{"b-1@b", " (node b runs Mason 2.13.2%s)"},
		{"c-1@c", " (this node runs Mason 2.18.0%s)"},
	} {
		if code, body := ask(x.device, daemon.HeaderMasonCLIVersion, "2.11.1"); code != 400 || !strings.Contains(body, fmt.Sprintf(x.note, client)+`"`) || strings.Count(body, "runs Mason") != 1 {
			t.Errorf("%s: %d %s", x.device, code, body)
		}
		if code, body := ask(x.device); code != 400 || !strings.Contains(body, fmt.Sprintf(x.note, "")+`"`) {
			t.Errorf("%s without a client version: %d %s", x.device, code, body)
		}
	}
	for _, x := range []struct {
		status int
		body   string
	}{
		{404, `{"error": {"message": "no device matches"}}`},
		{400, `{"error": {"message": "no route for ` + strings.Repeat("a", daemon.MissingBodyMax) + `"}}`},
		{409, `{"error": {"message": "no route for GET /v1/x"}}`},
		{400, `no route for GET /v1/x`},
	} {
		b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if !strings.HasSuffix(r.URL.Path, "/example") {
				return false
			}
			w.WriteHeader(x.status)
			_, _ = w.Write([]byte(x.body))
			return true
		})
		if code, body := ask("b-1@b"); code != x.status || body != x.body {
			t.Errorf("%d %.60s: relayed as %d %.200s", x.status, x.body, code, body)
		}
	}
}
