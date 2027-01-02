package wda

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/simulator"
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

// Phones of one team and iOS version that find no build share one: the others
// wait for the first's xcodebuild and run none of their own. They share its
// failure too, unless it is about the phone it was for.
func TestBuild_OneAtATimeInADirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Apple builds require macOS")
	}
	for _, c := range []struct {
		name, log string // why the build fails; "": it works
		runs      int
	}{
		{"works", "", 1},
		{"signing", "WebDriverAgent.xcodeproj: error: No signing certificate was found\n** TEST BUILD FAILED **", 1},
		{"its phone", "xcodebuild: error: Unable to find a destination matching the provided destination specifier", 3},
		{"its phone's profile", "error: Lab iPhone isn't registered in your developer account\n** TEST BUILD FAILED **", 3},
	} {
		t.Run(c.name, func(t *testing.T) { buildTogether(t, c.log, c.runs) })
	}
}

// A device lookup that hangs is no build: a hub gives a build
// more time, and would wait for the lookup without end.
func TestBuildState_ALookupIsNoBuild(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Apple builds require macOS")
	}
	t.Setenv("MAESTRO_TV_REMOTE_CONFIG", "")
	captureStdout(t)
	root := t.TempDir()
	t.Setenv("MAESTRO_RUNNER_HOME", root)
	config.ResetHome()
	t.Cleanup(config.ResetHome)
	// Each call is a line of asked, and waits for a file of its number.
	asked := filepath.Join(root, "asked")
	xcrun := "#!/bin/sh\necho >> '" + asked + "'\nn=$(($(wc -l < '" + asked + "')))\nwhile [ ! -e '" + root + "'/answer-$n ]; do sleep 0.02; done\nexit 1\n"
	for name, body := range map[string]string{"xcrun": xcrun, "xcodebuild": "#!/bin/sh\nexit 65\n"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	const udid = "00008110-00000000000000B1"
	buildTimes.Delete(udid)
	r := NewRunner(udid, "FIXTURETEAM", "example.fixture.wda")
	r.runtimeChecked, r.runtimeVersion = true, "26.6.1"
	r.listSimulators = func() ([]simulator.SimulatorDevice, error) { return nil, nil }
	r.lookupTV = notTV
	built := make(chan error, 1)
	go func() { built <- r.Build(context.Background()) }()
	lookups, done := 0, false
	for deadline := time.Now().Add(20 * time.Second); !done && time.Now().Before(deadline); {
		select {
		case err := <-built:
			if err == nil {
				t.Error("the build worked")
			}
			done = true
		case <-time.After(10 * time.Millisecond):
			if out, _ := os.ReadFile(asked); len(out) > lookups {
				lookups++
				if building, _ := BuildState(udid); building {
					t.Errorf("building while lookup %d does not answer", lookups)
				}
				if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("answer-%d", lookups)), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if !done || lookups < 2 {
		t.Fatalf("the build ended: %t, after %d lookups", done, lookups)
	}
	if building, ended := BuildState(udid); building || ended.IsZero() {
		t.Errorf("after the build: %t %s", building, ended)
	}
}

// Of the failures, those that the phones of one team and iOS version share.
func TestSharedBuildFailure(t *testing.T) {
	for _, c := range []struct {
		log      string
		timedOut bool
		want     bool
	}{
		{"CompileSwift normal arm64", true, true},
		{"CompileSwift normal arm64", false, false}, // killed, say
		{"error: No signing certificate was found\n** TEST BUILD FAILED **", false, true},
		{"\tIneligible destinations for the \"S\" scheme:\n\t\t{ platform:iOS, id:X, name:Lab iPhone, error:Lab iPhone is busy }", true, false},
		{"xcodebuild: error: Unable to find a destination", true, false},
	} {
		if got := sharedBuildFailure(c.log, c.timedOut); got != c.want {
			t.Errorf("%q, timed out %t: shared %t", c.log, c.timedOut, got)
		}
	}
}

// buildTogether has three phones build at once, with an xcodebuild that fails
// with log, and wants runs of it.
func buildTogether(t *testing.T, log string, runs int) {
	t.Setenv("MAESTRO_TV_REMOTE_CONFIG", "")
	captureStdout(t)
	root := t.TempDir()
	t.Setenv("MAESTRO_RUNNER_HOME", root)
	config.ResetHome()
	t.Cleanup(config.ResetHome)
	bin, ran, text := filepath.Join(root, "bin"), filepath.Join(root, "runs"), filepath.Join(root, "text")
	start := filepath.Join(root, "start") // no xcodebuild ends before it exists
	if err := os.Mkdir(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(text, []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"xcrun": "#!/bin/sh\nexit 1\n",
		"xcodebuild": "#!/bin/sh\nif [ \"$1\" = -version ]; then echo 'Xcode 27.2'; exit 0; fi\necho run >> '" + ran + "'\n" +
			"while [ $# -gt 0 ]; do [ \"$1\" = -derivedDataPath ] && out=$2; shift; done\nwhile [ ! -e '" + start + "' ]; do sleep 0.02; done\n" +
			"if [ -s '" + text + "' ]; then cat '" + text + "'; exit 65; fi\n" +
			"mkdir -p \"$out/Build/Products\"\n: > \"$out/Build/Products/x.xctestrun\"\n",
	} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	udids := []string{"00008110-00000000000000A1", "00008110-00000000000000A2", "00008110-00000000000000A3"}
	built := make(chan error, len(udids))
	for _, udid := range udids {
		buildTimes.Delete(udid)
		if building, ended := BuildState(udid); building || !ended.IsZero() {
			t.Errorf("before its build: %t %s", building, ended)
		}
		r := NewRunner(udid, "FIXTURETEAM", "example.fixture.wda")
		r.runtimeChecked, r.runtimeVersion = true, "26.6.1"
		r.listSimulators = func() ([]simulator.SimulatorDevice, error) { return nil, nil }
		r.lookupTV = notTV
		go func() { built <- r.Build(context.Background()) }()
	}
	for _, udid := range udids {
		building := false
		for range 1000 {
			if building, _ = BuildState(udid); building {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !building {
			t.Errorf("%s is not building", udid)
		}
	}
	if err := os.WriteFile(start, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for range udids {
		if err := <-built; (err != nil) != (log != "") || err != nil && !strings.Contains(err.Error(), strings.Split(log, "\n")[0]) {
			t.Errorf("built with %v", err)
		}
	}
	for _, udid := range udids {
		if building, ended := BuildState(udid); building || ended.IsZero() {
			t.Errorf("after its build: %t %s", building, ended)
		}
	}
	if out, _ := os.ReadFile(ran); strings.Count(string(out), "run") != runs {
		t.Errorf("xcodebuild ran, want %d times:\n%s", runs, out)
	}
}
