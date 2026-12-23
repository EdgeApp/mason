package flow

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func emulationStep[T Step](t *testing.T, src string) T {
	t.Helper()
	f, err := Parse([]byte("- "+strings.ReplaceAll(src, "\n", "\n  ")+"\n"), "t.yaml")
	if err != nil {
		t.Fatalf("%s: %v", src, err)
	}
	s, ok := f.Steps[0].(T)
	if !ok {
		t.Fatalf("%s: %T", src, f.Steps[0])
	}
	return s
}

func dataJSON(t *testing.T, e DeviceEmulation) string {
	t.Helper()
	b, err := json.Marshal(e.Data())
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSetDeviceEmulation_DecodesEveryField(t *testing.T) {
	s := emulationStep[*SetDeviceEmulationStep](t, `setDeviceEmulation:
  timezone: America/New_York
  locale: en_GB
  appId: com.example.app
  mediaFeatures:
    prefers-reduced-motion: reduce
    prefers-contrast: more
    prefers-color-scheme: dark
    forced-colors: active
  media: print
  touch: {enabled: true}
  safeAreaInsets: {top: 59, bottom: 34}
  label: phone`)
	want := DeviceEmulation{
		Timezone: "America/New_York", Locale: "en-GB", AppID: "com.example.app",
		MediaFeatures:  map[string]string{FeatureReducedMotion: "reduce", FeatureContrast: "more", FeatureColorScheme: "dark", FeatureForcedColors: "active"},
		Media:          "print",
		Touch:          &TouchEmulation{Enabled: true, MaxTouchPoints: 5},
		SafeAreaInsets: &SafeAreaInsets{Top: 59, Bottom: 34},
	}
	if !reflect.DeepEqual(s.DeviceEmulation, want) || s.Label() != "phone" || s.Type() != StepSetDeviceEmulation {
		t.Fatalf("step = %+v", s)
	}
	if got := s.Describe(); got != "setDeviceEmulation: timezone America/New_York, locale en-GB for com.example.app, prefers-reduced-motion reduce, prefers-contrast more, prefers-color-scheme dark, forced-colors active, media print, touch 5 points, safeAreaInsets 59/0/34/0" {
		t.Errorf("Describe = %q", got)
	}
	if got := dataJSON(t, s.DeviceEmulation); got != `{"appId":"com.example.app","locale":"en-GB","media":"print","mediaFeatures":{"forced-colors":"active","prefers-color-scheme":"dark","prefers-contrast":"more","prefers-reduced-motion":"reduce"},"safeAreaInsets":{"bottom":34,"left":0,"right":0,"top":59},"timezone":"America/New_York","touch":{"enabled":true,"maxTouchPoints":5}}` {
		t.Errorf("Data = %s", got)
	}
	if s := emulationStep[*SetDeviceEmulationStep](t, "setDeviceEmulation: {label: null, timezone: UTC}"); s.Timezone != "UTC" {
		t.Errorf("a null label: %+v", s)
	}
	off := emulationStep[*SetDeviceEmulationStep](t, "setDeviceEmulation: {touch: {enabled: false}}")
	if got := dataJSON(t, off.DeviceEmulation); got != `{"mediaFeatures":{},"touch":{"enabled":false}}` || !strings.HasSuffix(off.Describe(), "touch off") {
		t.Errorf("touch off = %s, %s", got, off.Describe())
	}
}

func TestDeviceEmulation_BareSteps(t *testing.T) {
	for _, src := range []string{"resetDeviceEmulation", "resetDeviceEmulation:", `resetDeviceEmulation: ""`} {
		if s := emulationStep[*ResetDeviceEmulationStep](t, src); len(s.Keys) != 0 || s.Describe() != "resetDeviceEmulation" || s.Type() != StepResetDeviceEmulation {
			t.Errorf("%s = %+v", src, s)
		}
	}
	s := emulationStep[*ResetDeviceEmulationStep](t, "resetDeviceEmulation: {keys: [timezone, prefers-contrast, mediaFeatures, '${KEY}']}")
	if s.Describe() != "resetDeviceEmulation: timezone, prefers-contrast, mediaFeatures, ${KEY}" {
		t.Errorf("Describe = %q", s.Describe())
	}
	if g := emulationStep[*GetDeviceEmulationStep](t, "getDeviceEmulation"); g.Type() != StepGetDeviceEmulation {
		t.Errorf("get = %+v", g)
	}
}

// getDeviceEmulation keeps the keys every step has.
func TestGetDeviceEmulation_KeepsTheCommonKeys(t *testing.T) {
	g := emulationStep[*GetDeviceEmulationStep](t, "getDeviceEmulation: {platform: android, optional: true, label: x, timeout: 500}")
	if g.Type() != StepGetDeviceEmulation || g.Platform != "android" || !g.Optional || g.StepLabel != "x" || g.TimeoutMs != 500 {
		t.Errorf("get = %+v", g)
	}
	if g := emulationStep[*GetDeviceEmulationStep](t, "getDeviceEmulation: {}"); g.Type() != StepGetDeviceEmulation {
		t.Errorf("get {} = %+v", g)
	}
}

func TestDeviceEmulation_Refusals(t *testing.T) {
	for src, want := range map[string]string{
		"setDeviceEmulation":                                               "name at least one of",
		"setDeviceEmulation: {}":                                           "name at least one of",
		"setDeviceEmulation: {appId: com.example.app}":                     "name at least one of",
		"setDeviceEmulation: {appId: com.example.app, timezone: UTC}":      "appId needs a locale",
		"setDeviceEmulation: {mediaFeatures: {}}":                          "name at least one of",
		"setDeviceEmulation: dark":                                         "cannot unmarshal",
		"setDeviceEmulation: {timeZone: UTC}":                              `no field "timeZone"`,
		"setDeviceEmulation: {touch: {enabled: true, points: 3}}":          `no field "points"`,
		"setDeviceEmulation: {touch: {maxTouchPoints: 3}}":                 "touch needs enabled",
		"setDeviceEmulation: {touch: {enabled: true, maxTouchPoints: 0}}":  "must be 1–16, got 0",
		"setDeviceEmulation: {touch: {enabled: true, maxTouchPoints: 17}}": "must be 1–16, got 17",
		"setDeviceEmulation: {touch: {enabled: true, maxTouchPoints: -1}}": "must be 1–16, got -1",
		"setDeviceEmulation: {touch: true}":                                "cannot unmarshal",
		"setDeviceEmulation: {safeAreaInsets: {up: 3}}":                    `no field "up"`,
		"setDeviceEmulation: {safeAreaInsets: {top: 3, left: -1}}":         "must be 0 or more",
		"setDeviceEmulation: {mediaFeatures: {prefers-motion: reduce}}":    `no media feature "prefers-motion"`,
		"setDeviceEmulation: {mediaFeatures: {prefers-contrast: high}}":    "must be one of more, less, custom, no-preference",
		"setDeviceEmulation: {media: tv}":                                  "media must be one of screen, print",
		"setDeviceEmulation: {timezone: '', locale: de}":                   "timezone is empty",
		"setDeviceEmulation: {timezone: Local}":                            "IANA time zone",
		"setDeviceEmulation: {timezone: Mars/X}":                           "IANA time zone",
		"setDeviceEmulation: {timezone: ../etc}":                           "IANA time zone",
		"setDeviceEmulation: {timezone: asia/tokyo}":                       "IANA time zone",
		"setDeviceEmulation: {locale: '!!'}":                               "locale must be a language tag",
		"setDeviceEmulation: {locale: und}":                                "locale must be a language tag",
		"setDeviceEmulation: {timezone: null, locale: en-GB}":              "timezone is null",
		"setDeviceEmulation: {timezone: , locale: en-GB}":                  "timezone is null",
		"setDeviceEmulation: {timezone: UTC, locale: ~}":                   "locale is null",
		"setDeviceEmulation: {locale: de, appId: null}":                    "appId is null",
		"setDeviceEmulation: {timezone: UTC, media: null}":                 "media is null",
		"setDeviceEmulation: {timezone: UTC, mediaFeatures: null}":         "mediaFeatures is null",
		"setDeviceEmulation: {timezone: UTC, touch: null}":                 "touch is null",
		"setDeviceEmulation: {timezone: UTC, safeAreaInsets: null}":        "safeAreaInsets is null",
		"setDeviceEmulation: {mediaFeatures: {prefers-contrast: null}}":    "mediaFeatures.prefers-contrast is null",
		"setDeviceEmulation: {touch: {enabled: null}}":                     "touch.enabled is null",
		"setDeviceEmulation: {touch: {enabled: true, maxTouchPoints: ~}}":  "touch.maxTouchPoints is null",
		"setDeviceEmulation: {safeAreaInsets: {top: 3, left: null}}":       "safeAreaInsets.left is null",
		"setDeviceEmulation: {label: &no null, timezone: *no, media: tv}":  "timezone is null",
		"setDeviceEmulation: {media: &no '', timezone: *no}":               "timezone is empty",
		"getDeviceEmulation: {keys: [timezone]}":                           `no field "keys"`,
		"getDeviceEmulation: timezone":                                     "takes no value",
		"resetDeviceEmulation: {keys: []}":                                 "keys names nothing",
		"resetDeviceEmulation: {keys: null}":                               "keys names nothing",
		"resetDeviceEmulation: {keys: }":                                   "keys names nothing",
		"resetDeviceEmulation: {keys: [null]}":                             "keys holds a null",
		"resetDeviceEmulation: {keys: [timezone, ~]}":                      "keys holds a null",
		"resetDeviceEmulation: {keys: ['']}":                               `no key ""`,
		"resetDeviceEmulation: {keys: ''}":                                 "cannot unmarshal",
		"resetDeviceEmulation: {keys: [appId]}":                            `no key "appId"`,
		"resetDeviceEmulation: {key: timezone}":                            `no field "key"`,
		"resetDeviceEmulation: {keys: {a: b}}":                             "cannot unmarshal",
		"resetDeviceEmulation: timezone":                                   "takes {keys: [timezone, …]}",
	} {
		_, err := Parse([]byte("- "+src+"\n"), "t.yaml")
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", src, err, want)
		}
	}
}

// A REST or JavaScript caller's nulls and empty list arrive as Go values.
func TestDeviceEmulation_RefusesNullsOfAnAPICall(t *testing.T) {
	for want, c := range map[string]struct {
		step  StepType
		value any
	}{
		"timezone is null":      {StepSetDeviceEmulation, map[string]any{"timezone": nil, "locale": "en-GB"}},
		"touch.enabled is null": {StepSetDeviceEmulation, map[string]any{"touch": map[string]any{"enabled": nil}}},
		"keys names nothing":    {StepResetDeviceEmulation, map[string]any{"keys": []any{}}},
		"keys holds a null":     {StepResetDeviceEmulation, map[string]any{"keys": []any{nil}}},
	} {
		if s, err := BuildStep(string(c.step), c.value, "t"); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%v = %+v, %v, want %q", c.value, s, err, want)
		}
	}
	for _, v := range []any{nil, map[string]any{}} {
		if s, err := BuildStep(string(StepResetDeviceEmulation), v, "t"); err != nil || len(s.(*ResetDeviceEmulationStep).Keys) != 0 {
			t.Errorf("a bare reset of %v = %+v, %v", v, s, err)
		}
	}
}

// yaml.v3 cuts 47.5 to 47 when it decodes an int; the step refuses it.
func TestDeviceEmulation_WholeNumbers(t *testing.T) {
	for src, want := range map[string]string{
		"touch: {enabled: true, maxTouchPoints: 2.7}": "touch.maxTouchPoints must be a whole number, got 2.7",
		"touch: {enabled: true, maxTouchPoints: 0.5}": "touch.maxTouchPoints must be a whole number, got 0.5",
		"safeAreaInsets: {top: 47.5}":                 "safeAreaInsets.top must be a whole number, got 47.5",
		"safeAreaInsets: {top: 1, left: 0.9}":         "safeAreaInsets.left must be a whole number, got 0.9",
		"safeAreaInsets: 3":                           "cannot unmarshal",
	} {
		_, err := Parse([]byte("- setDeviceEmulation: {"+src+"}\n"), "t.yaml")
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", src, err, want)
		}
	}
	s := emulationStep[*SetDeviceEmulationStep](t, "setDeviceEmulation: {safeAreaInsets: {top: 47.0}}")
	if s.SafeAreaInsets.Top != 47 {
		t.Errorf("47.0 = %+v", s.SafeAreaInsets)
	}
}

// A value that still holds a ${VAR} passes the parser, and is refused after
// expansion when it holds one still.
func TestDeviceEmulation_VariablesWaitForExpansion(t *testing.T) {
	s := emulationStep[*SetDeviceEmulationStep](t, `setDeviceEmulation:
  timezone: ${TZ}
  locale: ${LANG}
  media: ${MEDIA}
  mediaFeatures: {prefers-contrast: "${CONTRAST}"}`)
	for _, c := range []struct{ field, want string }{
		{"features", "prefers-contrast must be"}, {"timezone", "timezone must be"}, {"locale", "locale must be"}, {"media", "media must be"},
	} {
		e := s.Clone()
		if err := ValidateDeviceEmulation(&e, true); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", c.field, err)
		}
		switch c.field {
		case "features":
			s.MediaFeatures = nil
		case "timezone":
			s.Timezone = "UTC"
		case "locale":
			s.Locale = "de"
		}
	}
	if err := ValidateEmulationKeys([]string{"${K}"}, false); err != nil {
		t.Error(err)
	}
	if err := ValidateEmulationKeys([]string{"${K}"}, true); err == nil {
		t.Error("an unexpanded key passed")
	}
}

// Zones come from the host's files when it has them, and their spelling is
// checked against those files; else from the linked-in database.
func TestKnownTimezone(t *testing.T) {
	for zone, want := range map[string]bool{"Asia/Tokyo": true, "UTC": true, "Etc/GMT+5": true, "America/Argentina/Buenos_Aires": true, "America": false, "America/New_york": false,
		"posix/America/New_York": false, "right/UTC": false, "posixrules": false, "localtime": false, "Local": false} {
		if got := knownTimezone(zone); got != want {
			t.Errorf("%s: %v, want %v", zone, got, want)
		}
	}
	old := zoneInfoDirs
	t.Cleanup(func() { zoneInfoDirs = old })
	dir := t.TempDir()
	zoneInfoDirs = []string{filepath.Join(dir, "none"), dir}
	if !spelledAsZone("Asia/Tokyo") {
		t.Error("a zone the host has no file for was refused")
	}
	if err := os.MkdirAll(filepath.Join(dir, "Asia"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "Asia", "Tokyo"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if !spelledAsZone("Asia/Tokyo") {
		t.Error("a zone the host has was refused")
	}
}

func TestDeviceEmulation_MergeAndWithout(t *testing.T) {
	base := DeviceEmulation{
		Timezone: "Asia/Tokyo", Locale: "de-DE", AppID: "a.b", Media: "print",
		MediaFeatures: map[string]string{FeatureContrast: "more", FeatureColorScheme: "dark"},
		Touch:         &TouchEmulation{Enabled: true, MaxTouchPoints: 3}, SafeAreaInsets: &SafeAreaInsets{Top: 1, Left: 2},
	}
	got := base.Merge(DeviceEmulation{
		MediaFeatures: map[string]string{FeatureColorScheme: "light", FeatureReducedMotion: "reduce"},
		Touch:         &TouchEmulation{}, SafeAreaInsets: &SafeAreaInsets{Bottom: 9},
	})
	want := base.Clone()
	want.MediaFeatures = map[string]string{FeatureContrast: "more", FeatureColorScheme: "light", FeatureReducedMotion: "reduce"}
	want.Touch, want.SafeAreaInsets = &TouchEmulation{}, &SafeAreaInsets{Bottom: 9}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("merge = %s", got)
	}
	if base.MediaFeatures[FeatureColorScheme] != "dark" || !base.Touch.Enabled {
		t.Error("merge changed its receiver")
	}
	got = DeviceEmulation{}.Merge(base)
	if !reflect.DeepEqual(got, base) {
		t.Errorf("merge into nothing = %s", got)
	}
	got = base.Merge(DeviceEmulation{Locale: "fr", Timezone: "UTC", Media: "screen"})
	if got.Locale != "fr" || got.AppID != "" || got.Timezone != "UTC" || got.Media != "screen" {
		t.Errorf("merge = %s", got)
	}

	for key, gone := range map[string]string{
		EmulationTimezone: "timezone", EmulationLocale: "locale", EmulationMedia: "media", EmulationTouch: "touch",
		EmulationSafeAreaInsets: "safeAreaInsets", FeatureContrast: "prefers-contrast", EmulationMediaFeatures: "prefers-contrast prefers-color-scheme",
		FeatureForcedColors: "",
	} {
		left := base.Without([]string{key}).Keys()
		var want []string
		for _, k := range base.Keys() {
			if !strings.Contains(" "+gone+" ", " "+k+" ") {
				want = append(want, k)
			}
		}
		if !reflect.DeepEqual(left, want) {
			t.Errorf("without %s: %v, want %v", key, left, want)
		}
	}
	if !base.Without(nil).IsZero() || base.IsZero() || !(DeviceEmulation{}).Without([]string{FeatureContrast}).IsZero() {
		t.Error("without every key")
	}
}
