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
	//
	// LAN discovery (pkg/hub/mdns) is maestro-d-hub's alone: Mason's engine
	// gets its peers from its master, so neither it nor mason links mesh
	// discovery or advertising. (github.com/grandcat/zeroconf itself is in
	// every binary's graph through the iOS driver, go-ios/ios, which
	// resolves device addresses with it; that is not mesh discovery.)
	const hub, hubd, hubweb, hubcmd, mdns = "hub", "hubd", "hubweb", "cli/hubcmd", "hub/mdns"
	want := map[string][]string{
		"maestro-d-hub": {hub, hubd, hubweb, hubcmd, mdns},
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
		for _, pkg := range []string{hub, hubd, hubweb, hubcmd, mdns} {
			wanted := slices.Contains(want[name], pkg)
			if got := slices.Contains(deps, "github.com/devicelab-dev/maestro-runner/pkg/"+pkg); got != wanted {
				t.Errorf("%s imports %s: %t, want %t", name, pkg, got, wanted)
			}
		}
	}
}

// Only pkg/hub/mdns imports zeroconf directly: no other package of this
// module advertises or browses the LAN.
func TestBinaryImports_ZeroconfOnlyInMDNS(t *testing.T) {
	cmd := exec.Command("go", "list", "-f", "{{.ImportPath}} {{.Imports}}", "./...")
	cmd.Dir = "../.."
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list: %s (%v)", out, err)
	}
	var importers []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		pkg, imports, _ := strings.Cut(line, " ")
		if slices.Contains(strings.Fields(strings.Trim(imports, "[]")), "github.com/grandcat/zeroconf") {
			importers = append(importers, pkg)
		}
	}
	if len(importers) != 1 || importers[0] != "github.com/devicelab-dev/maestro-runner/pkg/hub/mdns" {
		t.Fatalf("zeroconf importers: %v", importers)
	}
}
