package netshape

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// U7: the browsers block parses, a missing key is 0, and a file without the
// block parses as before.
func TestParseConfig_Browsers(t *testing.T) {
	cfg, err := ParseConfig([]byte(`{"hubDevices": [{"id": "one"}], "browsers": {"generic": 2, "gpu": 1, "hevc": 16}}`))
	if err != nil {
		t.Fatal(err)
	}
	want := Browsers{Generic: 2, GPU: 1, HEVC: 16}
	if cfg.Browsers != want || cfg.Browsers.Total() != 19 {
		t.Fatalf("browsers = %+v", cfg.Browsers)
	}
	if len(cfg.Shared) != 1 || cfg.Shared[0] != "one" {
		t.Fatalf("shared = %v", cfg.Shared)
	}

	for _, data := range []string{`{"hubDevices": []}`, `{"hubDevices": [], "browsers": null}`, `{"hubDevices": [], "browsers": {}}`} {
		cfg, err := ParseConfig([]byte(data))
		if err != nil || cfg.Browsers != (Browsers{}) || cfg.Browsers.Total() != 0 {
			t.Fatalf("%s: %v %+v", data, err, cfg)
		}
	}
}

// U7: a count of 17, a negative count, a fraction or an unknown set key
// fails the whole file with a message naming it.
func TestParseConfig_BrowsersRefused(t *testing.T) {
	for _, c := range []struct{ block, want string }{
		{`{"gpu": 17}`, "browsers: gpu: 17 is not a count from 0 to 16"},
		{`{"generic": -1}`, "browsers: generic: -1 is not a count from 0 to 16"},
		{`{"videoDecode": 1.5}`, "videoDecode"},
		{`{"hevc": "2"}`, "hevc"},
		{`{"vp9": 1}`, `unknown field "vp9"`},
		{`[1]`, "browsers"},
	} {
		_, err := ParseConfig([]byte(`{"hubDevices": [], "browsers": ` + c.block + `}`))
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: err %v, want %q", c.block, err, c.want)
		}
	}
}

// U7: a config-API edit keeps the block verbatim, and LoadConfig reads it
// back.
func TestEditDeviceKeepsBrowsers(t *testing.T) {
	const block = `{"generic": 2, "hevc": 1}`
	path := filepath.Join(t.TempDir(), ConfigFileName)
	data := `{"hubDevices": [{"id": "one"}], "browsers": ` + block + `}`
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	description := "edited"
	if _, err := UpsertDevice(path, "one", DeviceFields{Description: &description}); err != nil {
		t.Fatal(err)
	}
	if err := RemoveDevice(path, "one"); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(got, []byte(`"browsers": `+block)) {
		t.Fatalf("lost the browsers block:\n%s", got)
	}
	cfg, err := LoadConfig(path)
	if err != nil || cfg.Browsers != (Browsers{Generic: 2, HEVC: 1}) || len(cfg.Shared) != 0 {
		t.Fatalf("%v %+v", err, cfg)
	}
}
