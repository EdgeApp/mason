package netshape

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// masond writes a device shaped through a UDM conditioner as two calls to
// its loopback relay (src/node/testDevicesConfig.ts relayCalls); the shared
// fixture is the config.json it generates for one such device, and
// testDevicesConfig.test.ts checks masond writes exactly that file. The
// engine must accept it, fill the relay's bearer from CONDITIONER_RELAY,
// and fill the set's body with typed values, which the relay's tests post
// byte for byte.
func TestConditionerConfigFixture(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "conditioner-config.json"))
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := ParseConfig(data)
	if err != nil {
		t.Fatalf("ParseConfig refused the conditioner fixture: %v", err)
	}
	d, ok := cfg.Lookup("phone-1")
	if !ok || !d.Shapeable() || !d.NeedsAddress {
		t.Fatalf("phone-1 = %+v, %t; want both calls and needsAddress", d, ok)
	}
	if cfg.SecretsFile != "/var/lib/mason/test-secrets/shaping.json" {
		t.Fatalf("secretsFile = %q", cfg.SecretsFile)
	}
	secrets := map[string]string{"CONDITIONER_RELAY": "relay-token"}

	set, err := FillSecrets(d.Set, Values{LatencyMs: 100}, "phone-1", secrets)
	if err != nil {
		t.Fatal(err)
	}
	if set.Method != "POST" || set.URL != "http://127.0.0.1:41000/conditioners/7/devices/phone-1/shape" {
		t.Fatalf("set = %s %s", set.Method, set.URL)
	}
	if got := set.Headers["Authorization"]; got != "Bearer relay-token" {
		t.Fatalf("set Authorization = %q", got)
	}
	want, err := os.ReadFile(filepath.Join("testdata", "conditioner-set-body.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(set.Body, bytes.TrimSpace(want)) {
		t.Fatalf("set body = %s, want %s", set.Body, bytes.TrimSpace(want))
	}

	reset, err := FillSecrets(d.Reset, Values{}, "phone-1", secrets)
	if err != nil {
		t.Fatal(err)
	}
	if reset.Method != "DELETE" || reset.URL != set.URL || reset.Body != nil {
		t.Fatalf("reset = %s %s %s", reset.Method, reset.URL, reset.Body)
	}
	if got := reset.Headers["Authorization"]; got != "Bearer relay-token" {
		t.Fatalf("reset Authorization = %q", got)
	}

	// Without the relay's token the call is refused before it is sent.
	if _, err := FillSecrets(d.Set, Values{}, "phone-1", nil); err == nil {
		t.Fatal("a set without CONDITIONER_RELAY was filled")
	}
}
