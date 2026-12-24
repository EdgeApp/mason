package daemon

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

// applyCapabilities is each device's capabilities as an answer carries
// them, with a config.json whose entries (id → capabilities JSON, "" for
// none) are written as given.
func applyCapabilities(t *testing.T, entries map[string]string, devs ...DeviceInfo) []DeviceInfo {
	t.Helper()
	env := newTestEnv(t, 0)
	var list []string
	for id, caps := range entries {
		e := `{"id": "` + id + `"`
		if caps != "" {
			e += `, "capabilities": ` + caps
		}
		list = append(list, e+"}")
	}
	data := `{"hubDevices": [` + strings.Join(list, ",\n") + `]}`
	if err := os.WriteFile(filepath.Join(Home(), "config.json"), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	env.s.ApplyDeviceConfig(devs)
	return devs
}

// A physical iPhone or iPad lists microphone and push and a physical
// Android device microphone, whatever class it is given; every other kind
// lists what it was configured with.
func TestDerivedFeatures_ByPlatformAndKind(t *testing.T) {
	const gpu = `["gpu"]`
	cases := []struct {
		name, entry string
		dev         DeviceInfo
		class, want string
	}{
		{"iPhone", "d", DeviceInfo{ID: "d", Platform: "ios", Kind: "device"}, "ios-phone", `["gpu","microphone","push"]`},
		{"iPhone, another class word", "d", DeviceInfo{ID: "d", Platform: "ios", Kind: "device"}, "ios-phone-plus", `["gpu","microphone","push"]`},
		{"iPad", "d", DeviceInfo{ID: "d", Platform: "ios", Kind: "device"}, "ipad", `["gpu","microphone","push"]`},
		{"Android phone", "d", DeviceInfo{ID: "d", Platform: "android", Kind: "device"}, "android-phone", `["gpu","microphone"]`},
		{"iOS simulator", "d", DeviceInfo{ID: "d", Platform: "ios", Kind: "simulator"}, "ios-phone", gpu},
		{"Android emulator by serial", "emulator-5554", DeviceInfo{ID: "emulator-5554", Platform: "android", Kind: "emulator", Name: "pix"}, "android-phone", gpu},
		{"Android emulator by AVD", "avd:pix", DeviceInfo{ID: "emulator-5554", Platform: "android", Kind: "emulator", Name: "pix"}, "android-phone", gpu},
		{"Apple TV", "d", DeviceInfo{ID: "d", Platform: "ios", Kind: "tv"}, "apple-tv", gpu},
		{"browser", "d", DeviceInfo{ID: "d", Platform: "web", Kind: "browser"}, "x", gpu},
		{"computer", "d", DeviceInfo{ID: "d", Platform: "macos", Kind: "computer"}, "x", gpu},
		{"mock", "d", DeviceInfo{ID: "d", Platform: "mock", Kind: "device"}, "x", gpu},
		{"no kind", "d", DeviceInfo{ID: "d", Platform: "ios"}, "ios-phone", gpu},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := applyCapabilities(t, map[string]string{c.entry: `{"class":"` + c.class + `","features":["gpu"]}`}, c.dev)
			if want := `{"class":"` + c.class + `","features":` + c.want + `}`; string(got[0].Capabilities) != want {
				t.Errorf("got %s, want %s", got[0].Capabilities, want)
			}
		})
	}
	t.Run("no class", func(t *testing.T) {
		got := applyCapabilities(t, map[string]string{"d": `{"features":["gpu"]}`}, DeviceInfo{ID: "d", Platform: "ios", Kind: "device"})
		if string(got[0].Capabilities) != `{"features":["gpu","microphone","push"]}` {
			t.Errorf("got %s", got[0].Capabilities)
		}
	})
}

// An adb serial that is not emulator-… is a device to discovery, a phone on
// wireless adb and an emulator reached as host:port alike. withoutFeatures
// makes the listing (kind device) and that emulator's attach (kind
// emulator) agree.
func TestDerivedFeatures_AndroidSerials(t *testing.T) {
	const id = "10.0.0.5:5555"
	const off = `{"class":"android-phone","features":["gpu"],"withoutFeatures":["microphone"]}`
	cases := []struct{ name, kind, caps, want string }{
		{"wireless adb", "device", `{"class":"android-phone","features":["gpu"]}`, `{"class":"android-phone","features":["gpu","microphone"]}`},
		{"withoutFeatures, kind device", "device", off, off},
		{"withoutFeatures, kind emulator", "emulator", off, off},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := applyCapabilities(t, map[string]string{id: c.caps}, DeviceInfo{ID: id, Platform: "android", Kind: c.kind})
			t.Logf("%s, kind %s, configured %s: lists %s", id, c.kind, c.caps, got[0].Capabilities)
			if string(got[0].Capabilities) != c.want {
				t.Errorf("want %s", c.want)
			}
		})
	}
}

// deriveCapabilities on a physical iPhone: what withoutFeatures keeps off,
// each shape features can have, and what is returned untouched.
func TestDeriveCapabilities(t *testing.T) {
	iPhone := DeviceInfo{ID: "d", Platform: "ios", Kind: "device"}
	cases := []struct{ name, in, want string }{
		// The override.
		{"push off", `{"features":["gpu"],"withoutFeatures":["push"]}`, `{"features":["gpu","microphone"],"withoutFeatures":["push"]}`},
		{"override before features", `{"withoutFeatures":["push"],"features":["gpu"]}`, `{"withoutFeatures":["push"],"features":["gpu","microphone"]}`},
		{"both off", `{"features":["gpu"], "withoutFeatures":["push","microphone"]}`, `{"features":["gpu"], "withoutFeatures":["push","microphone"]}`},
		{"unknown and non-string names", `{"features":[],"withoutFeatures":["laser",7,{"push":1}]}`, `{"features":["microphone","push"],"withoutFeatures":["laser",7,{"push":1}]}`},
		{"override not an array", `{"features":[],"withoutFeatures":"push"}`, `{"features":["microphone","push"],"withoutFeatures":"push"}`},
		{"configured wins", `{"features":["push"],"withoutFeatures":["push"]}`, `{"features":["push","microphone"],"withoutFeatures":["push"]}`},
		{"override with no features", `{"class":"x","withoutFeatures":["push"]}`, `{"class":"x","withoutFeatures":["push"],"features":["microphone"]}`},
		// The shapes of features.
		{"empty", `{"features":[]}`, `{"features":["microphone","push"]}`},
		{"absent", `{"class":"x"}`, `{"class":"x","features":["microphone","push"]}`},
		{"empty object", `{ }`, `{ "features":["microphone","push"]}`},
		{"complete", `{"features":["push", "microphone"]}`, `{"features":["push", "microphone"]}`},
		{"partly complete", `{"features":["microphone"]}`, `{"features":["microphone","push"]}`},
		{"escaped name", `{"features":["p\u0075sh"]}`, `{"features":["p\u0075sh","microphone"]}`},
		{"non-strings", `{"features":[1e400,{"push":true},null]}`, `{"features":[1e400,{"push":true},null,"microphone","push"]}`},
		{"spacing", "{\n  \"features\" : [\n    \"gpu\"\n  ]\n}\n", "{\n  \"features\" : [\n    \"gpu\"\n  ,\"microphone\",\"push\"]\n}\n"},
		{"blank array", `{"features":[ ],"a":1}`, `{"features":[ "microphone","push"],"a":1}`},
		{"repeated, the last counts", `{"features":["push"],"features":["gpu"]}`, `{"features":["push"],"features":["gpu","microphone","push"]}`},
		{"repeated override", `{"features":[],"withoutFeatures":["push"],"withoutFeatures":[]}`, `{"features":["microphone","push"],"withoutFeatures":["push"],"withoutFeatures":[]}`},
		{"nested features", `{"teamstation":{"features":["camera"]}}`, `{"teamstation":{"features":["camera"]},"features":["microphone","push"]}`},
		{"every other byte", `{"z":123456789012345678901234567890, "a":1e400,"features":["gpu"],"s":"\u00e9 ]}\"","like":{"id":"x","platform":"ios"}}`,
			`{"z":123456789012345678901234567890, "a":1e400,"features":["gpu","microphone","push"],"s":"\u00e9 ]}\"","like":{"id":"x","platform":"ios"}}`},
		// Returned as configured.
		{"features a string", `{"features":"gpu"}`, `{"features":"gpu"}`},
		{"features an object", `{"features":{"push":false}}`, `{"features":{"push":false}}`},
		{"features null", `{"features":null}`, `{"features":null}`},
		{"none", ``, ``},
		{"null", `null`, `null`},
		{"a string", `"features"`, `"features"`},
		{"a number", `1e400`, `1e400`},
		{"an array", `["gpu"]`, `["gpu"]`},
		{"a truncated value", `{"features":["gpu"`, `{"features":["gpu"`},
		{"a truncated key", `{"features`, `{"features`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := deriveCapabilities(iPhone, json.RawMessage(c.in))
			if string(got) != c.want {
				t.Errorf("got  %s\nwant %s", got, c.want)
			}
			if json.Valid([]byte(c.in)) && !json.Valid(got) {
				t.Errorf("not JSON: %s", got)
			}
		})
	}
}

// A phone with no capabilities, or a null one, still has none in its
// answer; a value that is not an object comes back as configured.
func TestDerivedFeatures_NoCapabilitiesObject(t *testing.T) {
	entries := map[string]string{"none": "", "null": "null", "string": `"text"`, "number": "7", "array": `["gpu"]`}
	var devs []DeviceInfo
	for id := range entries {
		devs = append(devs, DeviceInfo{ID: id, Platform: "ios", Kind: "device"})
	}
	for _, d := range applyCapabilities(t, entries, devs...) {
		want := entries[d.ID]
		if want == "null" {
			want = ""
		}
		if string(d.Capabilities) != want {
			t.Errorf("%s: got %s, want %q", d.ID, d.Capabilities, want)
		}
		if b, err := json.Marshal(d); err != nil || strings.Contains(string(b), "capabilities") != (want != "") {
			t.Errorf("%s serializes as %s (%v)", d.ID, b, err)
		}
	}
}

// Concurrent answers derive from the one config snapshot, so its bytes,
// spare capacity included, are never written.
func TestDeriveCapabilities_LeavesTheConfigAlone(t *testing.T) {
	const caps = `{"features":["gpu"]}`
	for _, in := range []string{caps, `{"class":"x"}`} {
		backing := append([]byte(in), "################################################################"...)
		before := slices.Clone(backing)
		shared := json.RawMessage(backing[:len(in)])
		var wg sync.WaitGroup
		for _, platform := range []string{"ios", "android"} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 200 {
					deriveCapabilities(DeviceInfo{Platform: platform, Kind: "device"}, shared)
				}
			}()
		}
		wg.Wait()
		if !slices.Equal(backing, before) {
			t.Errorf("the config changed: %s", backing)
		}
	}
}
