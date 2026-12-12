package hubd

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// sec-injection.1: a remote caller's session JavaScript http reaches
// nothing on the hub's loopback, through /eval and an evalScript step; a
// local caller's, and a principal's with testDevices.shell, does.
func TestSessionHTTPReachesNoHostForARemoteCaller(t *testing.T) {
	env := frontHubEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("loopback service"))
	}))
	defer srv.Close()
	get := `http.get('` + srv.URL + `/').body`
	ctx := context.Background()
	evalStep := daemon.StepsRequest{YAML: "- evalScript: \"${output.got = " + get + "}\"\n"}

	for _, tc := range []struct {
		name   string
		c      *daemon.Client
		device string
		reach  bool
	}{
		{"remote TCP caller", env.remote, "mock-1", false},
		{"principal with lease only", env.front("key:7", permsUse), "mock-2", false},
		{"principal with shell", env.front("key:8", permsUse+","+daemon.PermTestDevicesShell), "SIM-UP", true},
		{"local caller", env.local, "mock-1", true},
	} {
		res := env.lease(tc.c, daemon.LeaseRequest{Device: tc.device, Attach: &daemon.AttachConfig{}})
		v, err := tc.c.Eval(ctx, tc.device, get)
		if reached := err == nil && v == "loopback service"; reached != tc.reach {
			t.Errorf("%s: eval reached the loopback service: %v (%v, %v)", tc.name, reached, v, err)
		} else if !tc.reach && !strings.Contains(err.Error(), "refused") {
			t.Errorf("%s: eval error %v", tc.name, err)
		}
		out, err := tc.c.Steps(ctx, tc.device, evalStep, true)
		if ok := err == nil && out != nil && out.OK; ok != tc.reach {
			t.Errorf("%s: evalScript reached the loopback service: %v (%+v, %v)", tc.name, ok, out, err)
		}
		if _, err := tc.c.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
}
