package cli

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func TestSelectWDALauncher(t *testing.T) {
	for _, tc := range []struct {
		name, mode, host string
		sim              bool
		want             string
	}{
		{"Mac default", "", "darwin", false, "xcode"},
		{"Mac auto", "auto", "darwin", false, "xcode"},
		{"Mac old phone override", "installed", "darwin", false, "installed"},
		{"Linux default", "", "linux", false, "installed"},
		{"Linux auto", "auto", "linux", false, "installed"},
		{"Linux explicit", "installed", "linux", false, "installed"},
		{"simulator default", "auto", "darwin", true, "xcode"},
		{"simulator installed rejected", "installed", "darwin", true, ""},
		{"Linux Xcode rejected", "xcode", "linux", false, ""},
		{"Mac Xcode override", "xcode", "darwin", false, "xcode"},
		{"invalid mode", "typo", "darwin", false, ""},
		{"unsupported host", "auto", "windows", false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := selectWDALauncher(tc.mode, tc.host, tc.sim)
			if got != tc.want || (err != nil) != (tc.want == "") {
				t.Fatalf("got %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}
func TestInstalledLauncherAttachMapping(t *testing.T) {
	cfg := attachToRunConfig("fixture", daemon.AttachConfig{Platform: "ios", WDALauncher: "installed", WDABundleID: "com.example.wda"})
	if cfg.WDALauncher != "installed" || cfg.WDABundleID != "com.example.wda" {
		t.Fatalf("lost launcher/bundle: %+v", cfg)
	}
}
func BenchmarkSelectWDALauncher(b *testing.B) {
	for i := 0; i < b.N; i++ {
		_, _ = selectWDALauncher("auto", "linux", false)
	}
}
