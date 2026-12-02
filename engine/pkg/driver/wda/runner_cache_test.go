package wda

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/config"
)

// A physical iPhone's build for a team and bundle id (Mason's engine takes
// both from its configuration) is looked up under the name
// wdaBuildCacheName gives them, bundle included. An xctestrun already in
// its DerivedData (masond's build lands there) is used as is: no
// xcodebuild runs.
func TestBuild_UsesTheCacheForTheTeamAndBundle(t *testing.T) {
	cache := t.TempDir()
	config.SetCacheDir(cache)
	t.Cleanup(func() { config.SetCacheDir("") })
	// No xcrun on PATH: the UDID is no simulator, and nothing else runs.
	t.Setenv("PATH", t.TempDir())
	var xcodebuild []string
	execCommandContext = func(ctx context.Context, name string, args ...string) *exec.Cmd {
		xcodebuild = append(xcodebuild, name+" "+strings.Join(args, " "))
		return exec.CommandContext(ctx, "false")
	}
	t.Cleanup(func() { execCommandContext = exec.CommandContext })

	r := NewRunner("00008110-0000000000000000", "TEAMCFG001", "com.example.mason.wda")
	r.runtimeChecked, r.runtimeVersion = true, "26.6.1"
	dir := filepath.Join(cache, "wda-builds", wdaBuildCacheName(false, "26.6.1", "TEAMCFG001", "com.example.mason.wda"))
	if filepath.Base(dir) != "device-ios26.6.1-teamTEAMCFG001-bundlecom.example.mason.wda" {
		t.Fatalf("cache name %s", filepath.Base(dir))
	}
	products := filepath.Join(dir, "DerivedData", "Build", "Products")
	if err := os.MkdirAll(products, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(products, "x.xctestrun"), []byte("<plist/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout := os.Stdout
	os.Stdout = write
	buildErr := r.Build(context.Background())
	os.Stdout = stdout
	_ = write.Close()
	out, _ := io.ReadAll(read)
	if buildErr != nil {
		t.Fatal(buildErr)
	}
	if r.BuildDir() != dir || !strings.Contains(string(out), "Using cached WebDriverAgent build ("+filepath.Base(dir)+")") {
		t.Fatalf("build dir %s, output %q", r.BuildDir(), out)
	}
	if len(xcodebuild) != 0 {
		t.Fatalf("ran %v", xcodebuild)
	}
}
