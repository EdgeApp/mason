package netshape

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Mason's engine reads a device's name and lease maximum, the engine block
// and secretsFile from the same config.json maestro-d-hub reads.
func TestParseConfig_NameLeaseMaxAndEngine(t *testing.T) {
	cfg, err := ParseConfig([]byte(`{
		"hubDevices": [
			{"id": "one", "name": " Bench A ", "leaseMax": "30m"},
			{"id": "mac", "name": "Screen"},
			{"id": "two"}
		],
		"engine": {"leaseMax": "5m", "reservationLead": "12h", "wda": {"teamId": "TEAM000001", "bundleId": "com.example.mason.wda"}},
		"secretsFile": "shaping.json"
	}`))
	if err != nil {
		t.Fatal(err)
	}
	one := cfg.Devices["one"]
	if one.Name != "Bench A" || one.LeaseMax != 30*time.Minute {
		t.Fatalf("one = %+v", one)
	}
	if cfg.Devices["two"].Name != "" || cfg.Devices["two"].LeaseMax != 0 || cfg.Devices["mac"].Name != "Screen" {
		t.Fatalf("devices = %+v", cfg.Devices)
	}
	e := cfg.Engine
	if e == nil || e.LeaseMax != 5*time.Minute || e.ReservationLead != 12*time.Hour || e.WDA == nil ||
		e.WDA.TeamID != "TEAM000001" || e.WDA.BundleID != "com.example.mason.wda" {
		t.Fatalf("engine = %+v", e)
	}
	if cfg.SecretsFile != "shaping.json" {
		t.Fatalf("secretsFile = %q", cfg.SecretsFile)
	}
	// Each field alone; a wda with no bundle id; an empty block.
	for body, check := range map[string]func(*Engine) bool{
		`{"leaseMax": "1m"}`:                 func(e *Engine) bool { return e.LeaseMax == time.Minute && e.ReservationLead == 0 && e.WDA == nil },
		`{"reservationLead": "90m"}`:         func(e *Engine) bool { return e.ReservationLead == 90*time.Minute && e.LeaseMax == 0 },
		`{"wda": {"teamId": " TEAM2 "}}`:     func(e *Engine) bool { return e.WDA.TeamID == "TEAM2" && e.WDA.BundleID == "" },
		`{}`:                                 func(e *Engine) bool { return *e == Engine{} },
		`{"leaseMax": "1h30m", "wda": null}`: func(e *Engine) bool { return e.LeaseMax == 90*time.Minute && e.WDA == nil },
	} {
		cfg, err := ParseConfig([]byte(`{"hubDevices": [], "engine": ` + body + `}`))
		if err != nil || cfg.Engine == nil || !check(cfg.Engine) {
			t.Errorf("%s: %+v %v", body, cfg, err)
		}
	}
	if cfg, err := ParseConfig([]byte(`{"hubDevices": []}`)); err != nil || cfg.Engine != nil || cfg.SecretsFile != "" {
		t.Fatalf("no engine block: %+v %v", cfg, err)
	}
}

func TestParseConfig_NewFieldsRefused(t *testing.T) {
	for body, want := range map[string]string{
		`{"hubDevices": [{"id": "one", "leaseMax": "30s"}]}`:                                                      `device one: leaseMax: "30s" is less than 1m0s`,
		`{"hubDevices": [{"id": "one", "leaseMax": "soon"}]}`:                                                     `device one: leaseMax: "soon" is not a duration`,
		`{"hubDevices": [{"id": "one", "leaseMax": 30}]}`:                                                         `cannot unmarshal number`,
		`{"hubDevices": [], "engine": {"leaseMax": "59s"}}`:                                                       `engine: leaseMax: "59s" is less than 1m0s`,
		`{"hubDevices": [], "engine": {"reservationLead": "x"}}`:                                                  `engine: reservationLead: "x" is not a duration`,
		`{"hubDevices": [], "engine": {"wda": {"bundleId": "a.b"}}}`:                                              `engine: wda.teamId must be an Apple team id`,
		`{"hubDevices": [], "engine": {"wda": {"teamId": "TEAM/1"}}}`:                                             `engine: wda.teamId must be an Apple team id`,
		`{"hubDevices": [], "engine": {"wda": {"teamId": "T1", "bundleId": "a..b"}}}`:                             `engine: wda.bundleId "a..b" is not a bundle id`,
		`{"hubDevices": [], "engine": {"wda": {"teamId": "T1", "bundleId": "a b"}}}`:                              `engine: wda.bundleId "a b" is not a bundle id`,
		`{"hubDevices": [], "engine": {"lease": "5m"}}`:                                                           `unknown field "lease"`,
		`{"hubDevices": [], "engine": {"wda": {"teamId": "T1", "team": "T1"}}}`:                                   `unknown field "team"`,
		`{"hubDevices": [{"id": "one", "nickname": "x"}]}`:                                                        `unknown field "nickname"`,
		`{"hubDevices": [], "secretsFile": 3}`:                                                                    `cannot unmarshal number`,
		`{"hubDevices": [], "engine": "5m"}`:                                                                      `cannot unmarshal string`,
		`{"hubDevices": [], "engine": {"leaseMax": "5m"}, "engine2": {}}`:                                         `unknown field "engine2"`,
		`{"hubDevices": [], "engine": {"wda": {"teamId": "T1", "bundleId": "` + strings.Repeat("a", 156) + `"}}}`: `is not a bundle id`,
	} {
		_, err := ParseConfig([]byte(body))
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: err = %v, want %q", body, err, want)
		}
	}
}

// secretsFile is relative to config.json's directory, and refused at load
// when others can read it; one that does not exist yet loads.
func TestLoadConfig_SecretsFile(t *testing.T) {
	dir := t.TempDir()
	path := writeConfig(t, dir, `{"hubDevices": [], "secretsFile": "shaping.json"}`, 0o600)
	cfg, err := LoadConfig(path)
	if err != nil || cfg.SecretsFile != filepath.Join(dir, "shaping.json") {
		t.Fatalf("missing secrets file: %+v %v", cfg, err)
	}
	secrets := filepath.Join(dir, "shaping.json")
	if err := os.WriteFile(secrets, []byte(`{"TOKEN": "value"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadConfig(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(secrets, 0o644); err != nil {
		t.Fatal(err)
	}
	_, err = LoadConfig(path)
	var ce *ConfigError
	if !errors.As(err, &ce) || ce.Path != path || !strings.Contains(err.Error(), "secretsFile "+secrets+": mode 0644 is readable by others") ||
		strings.Contains(err.Error(), "value") {
		t.Fatalf("open secrets file: %v", err)
	}
	abs := filepath.Join(t.TempDir(), "elsewhere.json")
	path = writeConfig(t, dir, `{"hubDevices": [], "secretsFile": "`+abs+`"}`, 0o600)
	if cfg, err := LoadConfig(path); err != nil || cfg.SecretsFile != abs {
		t.Fatalf("absolute secrets file: %+v %v", cfg, err)
	}
	// A stat that fails for another reason than absence is the config's error.
	goosWas := goos
	t.Cleanup(func() { goos = goosWas })
	if err := checkSecretsMode(filepath.Join(path, "not-a-dir")); err == nil || !strings.Contains(err.Error(), "secretsFile:") {
		t.Fatalf("stat failure: %v", err)
	}
	goos = "windows"
	if err := checkSecretsMode(secrets); err != nil {
		t.Fatalf("windows mode: %v", err)
	}
}
