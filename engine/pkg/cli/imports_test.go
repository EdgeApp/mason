package cli

import (
	"os/exec"
	"slices"
	"strings"
	"testing"
)

func TestBinaryImports(t *testing.T) {
	// The hub apps may import the hub; the client binaries may not. Mason's
	// engine serves no page and has no hub commands: maestro-d-hub alone
	// imports hubweb and hubcmd.
	const hub, hubd, hubweb, hubcmd = "hub", "hubd", "hubweb", "cli/hubcmd"
	want := map[string][]string{
		"maestro-d-hub": {hub, hubd, hubweb, hubcmd},
		"mason-engine":  {hub, hubd},
		"maestro-d":     nil,
		"mason":         nil,
	}
	for _, name := range []string{"maestro-d", "maestro-d-hub", "mason-engine", "mason"} {
		cmd := exec.Command("go", "list", "-deps", "./cmd/"+name)
		cmd.Dir = "../.."
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("go list %s: %s (%v)", name, out, err)
		}
		deps := strings.Fields(string(out))
		for _, pkg := range []string{hub, hubd, hubweb, hubcmd} {
			wanted := slices.Contains(want[name], pkg)
			if got := slices.Contains(deps, "github.com/devicelab-dev/maestro-runner/pkg/"+pkg); got != wanted {
				t.Errorf("%s imports %s: %t, want %t", name, pkg, got, wanted)
			}
		}
	}
}
