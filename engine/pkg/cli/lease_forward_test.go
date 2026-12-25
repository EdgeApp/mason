package cli

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// U14: lease --forward sends require portForward, by selector and by
// device; without it the lease asks for nothing.
func TestLease_ForwardRequiresPortForward(t *testing.T) {
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	e := newMeshEntry(t)
	app := NewApp(meshBrand(e))
	// NewApp sets the process's brand: put maestro-d's back for the tests after.
	t.Cleanup(func() { NewApp(MaestroD) })
	for _, c := range []struct {
		args []string
		want []string
	}{
		{[]string{"lease", "--target", "scratch/alpha", "--platform", "android", "--forward"}, []string{daemon.RequirePortForward}},
		{[]string{"lease", "--target", "scratch/alpha", "--device", "mock-1", "--forward", "--no-attach"}, []string{daemon.RequirePortForward}},
		{[]string{"lease", "--target", "scratch/alpha", "--platform", "android", "--forward=false"}, nil},
		{[]string{"lease", "--target", "scratch/alpha", "--platform", "android"}, nil},
	} {
		t.Setenv("MASON_DAEMON_HOME", t.TempDir())
		e.reset()
		if _, errOut, code := runApp(t, app, c.args...); code != 0 {
			t.Fatalf("%v: exit %d %s", c.args, code, errOut)
		}
		body, ok := e.sent(http.MethodPost, "/leases")
		var req daemon.LeaseRequest
		if err := json.Unmarshal(body, &req); !ok || err != nil || !slices.Equal(req.Require, c.want) {
			t.Errorf("%v sent %s", c.args, body)
		}
	}
}

// A lease this client already holds is what lease prints again, but with
// --forward only when it was granted with it: any other could forward
// nothing, though the command said it was leased.
func TestLease_ForwardOnAHeldLease(t *testing.T) {
	// An emulator's held lease is found by its target, any other by the
	// device's id.
	for _, device := range []string{"mock-1", "emulator-5554"} {
		t.Run(device, func(t *testing.T) { forwardOnAHeldLease(t, device) })
	}
}

func forwardOnAHeldLease(t *testing.T, device string) {
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	e := newMeshEntry(t)
	app := NewApp(meshBrand(e))
	t.Cleanup(func() { NewApp(MaestroD) })
	args := []string{"lease", "--target", "scratch/alpha", "--device", device, "--no-attach"}
	if _, errOut, code := runApp(t, app, args...); code != 0 {
		t.Fatalf("lease: exit %d %s", code, errOut)
	}
	e.reset()
	forward := append(slices.Clone(args), "--forward")
	out, errOut, code := runApp(t, app, forward...)
	if code != daemon.CodeCapabilityUnavailable.ExitCode() || !strings.Contains(out+errOut, "taken without --forward: release it first") {
		t.Fatalf("a held lease without it: exit %d %s%s", code, out, errOut)
	}
	if _, sent := e.sent(http.MethodPost, "/leases"); sent {
		t.Fatal("asked for another lease")
	}
	// Without --forward the held lease is printed as before; with it, one
	// granted with it is.
	if out, errOut, code := runApp(t, app, args...); code != 0 || !strings.Contains(out, "L-"+device+"@alpha") {
		t.Fatalf("the held lease: exit %d %s%s", code, out, errOut)
	}
	e.forwards = true
	if out, errOut, code := runApp(t, app, forward...); code != 0 || !strings.Contains(out, "L-"+device+"@alpha") {
		t.Fatalf("a held lease with it: exit %d %s%s", code, out, errOut)
	}
}
