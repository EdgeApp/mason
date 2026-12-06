package version_test

import (
	"os/exec"
	"strings"
	"testing"
)

func TestBinariesReportBuildVersion(t *testing.T) {
	for _, name := range []string{"maestro-d", "maestro-d-hub", "mason-engine"} {
		cmd := exec.Command("go", "run", "-ldflags", "-X github.com/devicelab-dev/maestro-runner/pkg/version.Version=4.0.0-check", "./cmd/"+name, "version")
		cmd.Dir = "../.."
		out, err := cmd.CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != "4.0.0-check" {
			t.Errorf("%s version: %s (%v)", name, out, err)
		}
	}
}

func TestMasonReportsBothVersions(t *testing.T) {
	stamp := "-X github.com/devicelab-dev/maestro-runner/pkg/version.Version=4.0.0-check"
	for ldflags, want := range map[string]string{
		stamp: "mason 0.0.0-dev (engine 4.0.0-check, maestro-runner ",
		stamp + " -X github.com/devicelab-dev/maestro-runner/pkg/mason.Version=2.0.0-check": "mason 2.0.0-check (engine 4.0.0-check, maestro-runner ",
	} {
		cmd := exec.Command("go", "run", "-ldflags", ldflags, "./cmd/mason", "--version")
		cmd.Dir = "../.."
		out, err := cmd.CombinedOutput()
		if first, _, _ := strings.Cut(string(out), "\n"); err != nil || !strings.HasPrefix(first, want) {
			t.Errorf("mason --version with %s: %s (%v)", ldflags, out, err)
		}
	}
}
