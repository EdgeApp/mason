package flow

// maestro-d: setDeviceEmulation, resetDeviceEmulation and getDeviceEmulation:
// one emulation state for the browser, Android and iOS. This file holds the
// steps, the values they accept, and the pure operations on the state
// (merge, reset) that every driver shares.

import (
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"
	_ "time/tzdata" // a host without zone files answers as every other does

	"golang.org/x/text/language"
	"gopkg.in/yaml.v3"
)

// The keys of an emulation, as resetDeviceEmulation names them. A media
// feature is a key by its own name too.
const (
	EmulationTimezone       = "timezone"
	EmulationLocale         = "locale"
	EmulationMediaFeatures  = "mediaFeatures"
	EmulationMedia          = "media"
	EmulationTouch          = "touch"
	EmulationSafeAreaInsets = "safeAreaInsets"
)

// The media features an emulation holds.
const (
	FeatureReducedMotion = "prefers-reduced-motion"
	FeatureContrast      = "prefers-contrast"
	FeatureColorScheme   = "prefers-color-scheme"
	FeatureForcedColors  = "forced-colors"
)

// MediaFeatureNames lists the media features in the order every message and
// every call to a device names them.
var MediaFeatureNames = []string{FeatureReducedMotion, FeatureContrast, FeatureColorScheme, FeatureForcedColors}

// mediaFeatureValues are the values each media feature takes.
var mediaFeatureValues = map[string][]string{
	FeatureReducedMotion: {"reduce", "no-preference"},
	FeatureContrast:      {"more", "less", "custom", "no-preference"},
	FeatureColorScheme:   {"dark", "light"},
	FeatureForcedColors:  {"active", "none"},
}

// mediaTypes are the values media takes.
var mediaTypes = []string{"screen", "print"}

// emulationResetKeys are the keys resetDeviceEmulation takes.
var emulationResetKeys = append([]string{EmulationTimezone, EmulationLocale, EmulationMedia, EmulationTouch, EmulationSafeAreaInsets, EmulationMediaFeatures}, MediaFeatureNames...)

// DefaultMaxTouchPoints is touch's maxTouchPoints when the step names none,
// and MaxTouchPoints the most Chromium takes.
const (
	DefaultMaxTouchPoints = 5
	MaxTouchPoints        = 16
)

// TouchEmulation is a touch screen, or with Enabled false a device without one.
type TouchEmulation struct {
	Enabled        bool `yaml:"enabled"`
	MaxTouchPoints int  `yaml:"maxTouchPoints"`
}

// SafeAreaInsets are the env(safe-area-inset-*) values, in CSS pixels.
type SafeAreaInsets struct {
	Top    int `yaml:"top"`
	Bottom int `yaml:"bottom"`
	Left   int `yaml:"left"`
	Right  int `yaml:"right"`
}

// DeviceEmulation is a set of emulated settings: what a step asks for, and
// what is in force on a device. A nil or empty field is not named, or not
// set.
type DeviceEmulation struct {
	Timezone string `yaml:"timezone"` // IANA time zone (America/New_York); ${VAR} allowed
	Locale   string `yaml:"locale"`   // BCP 47 language tag (en-GB): on the browser Intl, navigator.language(s) and Accept-Language, on Android one app's language; ${VAR} allowed
	AppID    string `yaml:"appId"`    // The app Android's locale goes to (default: the app last launched, else the session's), refused without a locale; ${VAR} allowed. The browser ignores it
	// Media features by name: prefers-reduced-motion (reduce, no-preference), prefers-contrast (more, less, custom, no-preference), prefers-color-scheme (dark, light), forced-colors (active, none); ${VAR} allowed in a value
	MediaFeatures  map[string]string `yaml:"mediaFeatures"`
	Media          string            `yaml:"media"`          // CSS media type: screen or print; ${VAR} allowed
	Touch          *TouchEmulation   `yaml:"touch"`          // Touch screen: {enabled, maxTouchPoints} (maxTouchPoints 1–16, default 5)
	SafeAreaInsets *SafeAreaInsets   `yaml:"safeAreaInsets"` // env(safe-area-inset-*) in CSS pixels: {top, bottom, left, right}, one left out is 0
}

// Clone is a copy that shares nothing with e.
func (e DeviceEmulation) Clone() DeviceEmulation {
	e.MediaFeatures = maps.Clone(e.MediaFeatures)
	if e.Touch != nil {
		t := *e.Touch
		e.Touch = &t
	}
	if e.SafeAreaInsets != nil {
		i := *e.SafeAreaInsets
		e.SafeAreaInsets = &i
	}
	return e
}

// Keys lists what e names, in a fixed order, each media feature by its own
// name. An appId alone names nothing.
func (e DeviceEmulation) Keys() []string {
	var keys []string
	if e.Timezone != "" {
		keys = append(keys, EmulationTimezone)
	}
	if e.Locale != "" {
		keys = append(keys, EmulationLocale)
	}
	for _, f := range MediaFeatureNames {
		if e.MediaFeatures[f] != "" {
			keys = append(keys, f)
		}
	}
	if e.Media != "" {
		keys = append(keys, EmulationMedia)
	}
	if e.Touch != nil {
		keys = append(keys, EmulationTouch)
	}
	if e.SafeAreaInsets != nil {
		keys = append(keys, EmulationSafeAreaInsets)
	}
	return keys
}

// IsZero reports whether e names nothing.
func (e DeviceEmulation) IsZero() bool { return len(e.Keys()) == 0 }

// Merge is e with every key want names replaced by want's value. The media
// features merge one by one; touch and safeAreaInsets are each one value.
func (e DeviceEmulation) Merge(want DeviceEmulation) DeviceEmulation {
	out, want := e.Clone(), want.Clone()
	if want.Timezone != "" {
		out.Timezone = want.Timezone
	}
	if want.Locale != "" {
		out.Locale, out.AppID = want.Locale, want.AppID
	}
	for f, v := range want.MediaFeatures {
		if out.MediaFeatures == nil {
			out.MediaFeatures = map[string]string{}
		}
		out.MediaFeatures[f] = v
	}
	if want.Media != "" {
		out.Media = want.Media
	}
	if want.Touch != nil {
		out.Touch = want.Touch
	}
	if want.SafeAreaInsets != nil {
		out.SafeAreaInsets = want.SafeAreaInsets
	}
	return out
}

// Without is e with keys taken out: every key when there are none.
func (e DeviceEmulation) Without(keys []string) DeviceEmulation {
	if len(keys) == 0 {
		return DeviceEmulation{}
	}
	out := e.Clone()
	for _, k := range keys {
		switch k {
		case EmulationTimezone:
			out.Timezone = ""
		case EmulationLocale:
			out.Locale, out.AppID = "", ""
		case EmulationMedia:
			out.Media = ""
		case EmulationTouch:
			out.Touch = nil
		case EmulationSafeAreaInsets:
			out.SafeAreaInsets = nil
		case EmulationMediaFeatures:
			out.MediaFeatures = nil
		default:
			delete(out.MediaFeatures, k)
		}
	}
	return out
}

// Data is e as a step's data: mediaFeatures always, any other key only
// while it is set.
func (e DeviceEmulation) Data() map[string]any {
	features := map[string]string{}
	maps.Copy(features, e.MediaFeatures)
	data := map[string]any{EmulationMediaFeatures: features}
	if e.Timezone != "" {
		data[EmulationTimezone] = e.Timezone
	}
	if e.Locale != "" {
		data[EmulationLocale] = e.Locale
		if e.AppID != "" {
			data["appId"] = e.AppID
		}
	}
	if e.Media != "" {
		data[EmulationMedia] = e.Media
	}
	if t := e.Touch; t != nil {
		touch := map[string]any{"enabled": t.Enabled}
		if t.Enabled {
			touch["maxTouchPoints"] = t.MaxTouchPoints
		}
		data[EmulationTouch] = touch
	}
	if i := e.SafeAreaInsets; i != nil {
		data[EmulationSafeAreaInsets] = map[string]any{"top": i.Top, "bottom": i.Bottom, "left": i.Left, "right": i.Right}
	}
	return data
}

// String names every key with its value, for a step's description and
// message.
func (e DeviceEmulation) String() string {
	parts := make([]string, 0, len(e.Keys()))
	for _, k := range e.Keys() {
		var v string
		switch k {
		case EmulationTimezone:
			v = e.Timezone
		case EmulationLocale:
			if v = e.Locale; e.AppID != "" {
				v += " for " + e.AppID
			}
		case EmulationMedia:
			v = e.Media
		case EmulationTouch:
			if v = "off"; e.Touch.Enabled {
				v = fmt.Sprintf("%d points", e.Touch.MaxTouchPoints)
			}
		case EmulationSafeAreaInsets:
			i := e.SafeAreaInsets
			v = fmt.Sprintf("%d/%d/%d/%d", i.Top, i.Right, i.Bottom, i.Left)
		default:
			v = e.MediaFeatures[k]
		}
		parts = append(parts, k+" "+v)
	}
	return strings.Join(parts, ", ")
}

// SetDeviceEmulationStep emulates user preferences and device settings until resetDeviceEmulation or the end of the session, which puts back what the device had: a key that is named replaces its value and every other key stays. The browser takes every key, on the current tab and each tab made current. Android takes prefers-reduced-motion, prefers-contrast (more, no-preference), prefers-color-scheme, timezone (Android 12 and later) and an app's locale (Android 13 and later), as the device's own settings. An iPhone, an iPad and their simulators take prefers-reduced-motion, prefers-contrast (more, no-preference) and prefers-color-scheme, as the device's own settings. Any other device answers UNSUPPORTED. A call naming a key the device cannot emulate answers UNSUPPORTED listing each one and changes nothing. It answers the emulation in force, as getDeviceEmulation does, and shares its state with setDarkMode and toggleDarkMode there.
type SetDeviceEmulationStep struct {
	BaseStep        `yaml:",inline"`
	DeviceEmulation `yaml:",inline"`
}

// Describe names the settings.
func (s *SetDeviceEmulationStep) Describe() string {
	return "setDeviceEmulation: " + s.DeviceEmulation.String()
}

// ResetDeviceEmulationStep puts settings setDeviceEmulation, setDarkMode or toggleDarkMode changed back to what the device had before the session: the keys named, or every key. A key that is not set, or that the device cannot emulate, is no error. It answers the emulation still in force.
type ResetDeviceEmulationStep struct {
	BaseStep `yaml:",inline"`
	Keys     []string `yaml:"keys"` // What to reset (default: everything): timezone, locale, media, touch, safeAreaInsets, mediaFeatures (all of them) or one media feature's name; ${VAR} allowed
}

// Describe names the keys.
func (s *ResetDeviceEmulationStep) Describe() string {
	if len(s.Keys) == 0 {
		return string(StepResetDeviceEmulation)
	}
	return "resetDeviceEmulation: " + strings.Join(s.Keys, ", ")
}

// GetDeviceEmulationStep answers the emulation this session has in force: mediaFeatures always ({} when none is set), and timezone, locale, media, touch and safeAreaInsets while set. {mediaFeatures: {}} means the device is as the session found it.
type GetDeviceEmulationStep struct {
	BaseStep `yaml:",inline"`
}

// timezonePattern is the shape of an IANA zone name, which keeps a path out
// of time.LoadLocation.
var timezonePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+/-]*$`)

// zoneInfoDirs are where a host keeps its zone files.
var zoneInfoDirs = []string{"/usr/share/zoneinfo", "/usr/share/lib/zoneinfo", "/usr/lib/locale/TZ", "/etc/zoneinfo"}

// ValidateDeviceEmulation checks a setDeviceEmulation's values and writes
// back their final form (a canonical locale, touch's default). Until the
// executor has expanded the step, a value that still holds a ${VAR} waits.
func ValidateDeviceEmulation(e *DeviceEmulation, expanded bool) error {
	waits := func(v string) bool { return !expanded && strings.Contains(v, "${") }
	fail := func(format string, args ...any) error {
		return fmt.Errorf("setDeviceEmulation: "+format, args...)
	}
	for f, v := range e.MediaFeatures {
		values, ok := mediaFeatureValues[f]
		if !ok {
			return fail("no media feature %q; it takes %s", f, strings.Join(MediaFeatureNames, ", "))
		}
		if !waits(v) && !slices.Contains(values, v) {
			return fail("%s must be one of %s, got %q", f, strings.Join(values, ", "), v)
		}
	}
	if e.IsZero() {
		return fail("name at least one of %s", strings.Join([]string{EmulationTimezone, EmulationLocale, EmulationMediaFeatures, EmulationMedia, EmulationTouch, EmulationSafeAreaInsets}, ", "))
	}
	if e.AppID != "" && e.Locale == "" {
		return fail("appId needs a locale, the only setting that is one app's")
	}
	if e.Timezone != "" && !waits(e.Timezone) && !knownTimezone(e.Timezone) {
		return fail("timezone must be an IANA time zone such as America/New_York, got %q", e.Timezone)
	}
	if e.Locale != "" && !waits(e.Locale) {
		tag, err := language.Parse(e.Locale)
		if err != nil || tag == language.Und {
			return fail("locale must be a language tag such as en-GB, got %q", e.Locale)
		}
		e.Locale = tag.String()
	}
	if e.Media != "" && !waits(e.Media) && !slices.Contains(mediaTypes, e.Media) {
		return fail("media must be one of %s, got %q", strings.Join(mediaTypes, ", "), e.Media)
	}
	if t := e.Touch; t != nil {
		if t.MaxTouchPoints == 0 {
			t.MaxTouchPoints = DefaultMaxTouchPoints
		}
		if t.MaxTouchPoints < 1 || t.MaxTouchPoints > MaxTouchPoints {
			return fail("touch.maxTouchPoints must be 1–%d, got %d", MaxTouchPoints, t.MaxTouchPoints)
		}
	}
	if i := e.SafeAreaInsets; i != nil && min(i.Top, i.Bottom, i.Left, i.Right) < 0 {
		return fail("safeAreaInsets must be 0 or more, got top %d, bottom %d, left %d, right %d", i.Top, i.Bottom, i.Left, i.Right)
	}
	return nil
}

// CheckExpanded refuses a value that written, the step before its variables
// were expanded, names and e, the step after it, does not: the setting would
// silently be left alone.
func (e DeviceEmulation) CheckExpanded(written DeviceEmulation) error {
	for _, v := range []struct{ key, was, is string }{
		{EmulationTimezone, written.Timezone, e.Timezone},
		{EmulationLocale, written.Locale, e.Locale},
		{"appId", written.AppID, e.AppID},
		{EmulationMedia, written.Media, e.Media},
	} {
		if v.was != "" && v.is == "" {
			return fmt.Errorf("setDeviceEmulation: %s is empty: %s expands to nothing", v.key, v.was)
		}
	}
	return nil
}

// hostOnlyZones matches the zone files a host adds beside the IANA names. A
// device knows none of them, and Chromium takes one without an error and
// keeps the zone it had.
var hostOnlyZones = regexp.MustCompile(`^(posix/.*|right/.*|posixrules|localtime|Local)$`)

// knownTimezone reports whether name is a zone of the IANA database.
func knownTimezone(name string) bool {
	if hostOnlyZones.MatchString(name) || !timezonePattern.MatchString(name) {
		return false
	}
	if _, err := time.LoadLocation(name); err != nil {
		return false
	}
	return spelledAsZone(name)
}

// spelledAsZone refuses asia/tokyo, which a Mac's case-insensitive disk
// opens and Chromium and Android do not know.
func spelledAsZone(name string) bool {
	for _, dir := range zoneInfoDirs {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			continue
		}
		for _, part := range strings.Split(name, "/") {
			entries, err := os.ReadDir(dir)
			if err != nil {
				return true
			}
			if !slices.ContainsFunc(entries, func(e os.DirEntry) bool { return e.Name() == part }) {
				return false
			}
			dir = filepath.Join(dir, part)
		}
		return true
	}
	return true // the zone came from the linked-in database, which is case-sensitive
}

// ValidateEmulationKeys checks resetDeviceEmulation's keys. Until the
// executor has expanded them, one that still holds a ${VAR} waits.
func ValidateEmulationKeys(keys []string, expanded bool) error {
	for _, k := range keys {
		if !expanded && strings.Contains(k, "${") {
			continue
		}
		if !slices.Contains(emulationResetKeys, k) {
			return fmt.Errorf("resetDeviceEmulation: no key %q; it takes %s", k, strings.Join(emulationResetKeys, ", "))
		}
	}
	return nil
}

// isNoValue reports whether a step was written with no value at all.
func isNoValue(n *yaml.Node) bool {
	return n.Kind == yaml.ScalarNode && (n.Tag == "!!null" || n.Value == "")
}

// isNull reports whether a value was written as null, or with nothing after
// its colon. yaml.v3 leaves such a field as it was, and drops such an item of
// a list, without an error.
func isNull(n *yaml.Node) bool {
	if n.Kind == yaml.AliasNode {
		n = n.Alias
	}
	return n.ShortTag() == "!!null"
}

// emulationNullAdvice ends the refusal of a null setting.
const emulationNullAdvice = "give it a value, or put a setting back with resetDeviceEmulation"

// refuseNulls refuses a null among the values of a mapping's keys, all of
// them when none is named: a caller that sends one to clear a setting would
// get a success with the setting still there. Its error ends with advice.
func refuseNulls(n *yaml.Node, what, advice string, keys ...string) error {
	if n == nil || n.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(n.Content); i += 2 {
		if isNull(n.Content[i+1]) && (len(keys) == 0 || slices.Contains(keys, n.Content[i].Value)) {
			return fmt.Errorf("%s%s is null: %s", what, n.Content[i].Value, advice)
		}
	}
	return nil
}

// mapValue is the value of key in a mapping node, nil when it has none.
func mapValue(n *yaml.Node, key string) *yaml.Node {
	if n.Kind == yaml.MappingNode {
		for i := 0; i+1 < len(n.Content); i += 2 {
			if n.Content[i].Value == key {
				if v := n.Content[i+1]; v.Kind == yaml.AliasNode {
					return v.Alias
				}
				return n.Content[i+1]
			}
		}
	}
	return nil
}

// checkWholeNumbers refuses a fraction among a mapping's values, or those of
// keys when it is given any, which
// yaml.v3 would cut to a whole number without an error.
func checkWholeNumbers(n *yaml.Node, what string, keys ...string) error {
	if n.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(n.Content); i += 2 {
		if len(keys) > 0 && !slices.Contains(keys, n.Content[i].Value) {
			continue
		}
		var v float64
		if err := n.Content[i+1].Decode(&v); err == nil && v != math.Trunc(v) {
			return fmt.Errorf("%s.%s must be a whole number, got %s", what, n.Content[i].Value, n.Content[i+1].Value)
		}
	}
	return nil
}

// decodeSetDeviceEmulation reads setDeviceEmulation. A misspelled key would
// silently leave its setting alone, so an unknown one is refused.
func decodeSetDeviceEmulation(s *SetDeviceEmulationStep, n *yaml.Node, sourcePath string) (Step, error) {
	err := func() error {
		if isNoValue(n) {
			return ValidateDeviceEmulation(&s.DeviceEmulation, false)
		}
		if err := checkKnownKeys(n, reflect.TypeOf(*s), "setDeviceEmulation"); err != nil {
			return err
		}
		if err := refuseNulls(n, "setDeviceEmulation: ", emulationNullAdvice, EmulationTimezone, EmulationLocale, "appId", EmulationMediaFeatures, EmulationMedia, EmulationTouch, EmulationSafeAreaInsets); err != nil {
			return err
		}
		for _, key := range []string{EmulationMediaFeatures, EmulationTouch, EmulationSafeAreaInsets} {
			if err := refuseNulls(mapValue(n, key), "setDeviceEmulation: "+key+".", emulationNullAdvice); err != nil {
				return err
			}
		}
		for _, key := range []string{EmulationTimezone, EmulationLocale, "appId", EmulationMedia} {
			if v := mapValue(n, key); v != nil && v.Tag == "!!str" && v.Value == "" {
				return fmt.Errorf("setDeviceEmulation: %s is empty", key)
			}
		}
		if touch := mapValue(n, EmulationTouch); touch != nil {
			if err := checkKnownKeys(touch, reflect.TypeOf(TouchEmulation{}), "setDeviceEmulation: touch"); err != nil {
				return err
			}
			if touch.Kind == yaml.MappingNode && mapValue(touch, "enabled") == nil {
				return errors.New("setDeviceEmulation: touch needs enabled (true or false)")
			}
			if err := checkWholeNumbers(touch, "setDeviceEmulation: touch"); err != nil {
				return err
			}
			if p := mapValue(touch, "maxTouchPoints"); p != nil && p.Value == "0" {
				return fmt.Errorf("setDeviceEmulation: touch.maxTouchPoints must be 1–%d, got 0", MaxTouchPoints)
			}
		}
		if insets := mapValue(n, EmulationSafeAreaInsets); insets != nil {
			if err := checkKnownKeys(insets, reflect.TypeOf(SafeAreaInsets{}), "setDeviceEmulation: safeAreaInsets"); err != nil {
				return err
			}
			if err := checkWholeNumbers(insets, "setDeviceEmulation: safeAreaInsets"); err != nil {
				return err
			}
		}
		if err := n.Decode(s); err != nil {
			return err
		}
		return ValidateDeviceEmulation(&s.DeviceEmulation, false)
	}()
	if err != nil {
		return nil, wrapParseError(sourcePath, n.Line, err)
	}
	s.StepType = StepSetDeviceEmulation
	return s, nil
}

// decodeGetDeviceEmulation reads getDeviceEmulation: nothing at all, or the
// keys every step has.
func decodeGetDeviceEmulation(s *GetDeviceEmulationStep, n *yaml.Node, sourcePath string) (Step, error) {
	err := func() error {
		if isNoValue(n) {
			return nil
		}
		if n.Kind != yaml.MappingNode {
			return errors.New("getDeviceEmulation takes no value")
		}
		if err := checkKnownKeys(n, reflect.TypeOf(*s), "getDeviceEmulation"); err != nil {
			return err
		}
		return n.Decode(s)
	}()
	if err != nil {
		return nil, wrapParseError(sourcePath, n.Line, err)
	}
	s.StepType = StepGetDeviceEmulation
	return s, nil
}

// decodeResetDeviceEmulation reads resetDeviceEmulation: nothing at all, or
// the keys to reset.
func decodeResetDeviceEmulation(s *ResetDeviceEmulationStep, n *yaml.Node, sourcePath string) (Step, error) {
	err := func() error {
		if isNoValue(n) {
			return nil
		}
		if n.Kind != yaml.MappingNode {
			return errors.New("resetDeviceEmulation takes {keys: [timezone, …]}, or nothing to reset every key")
		}
		if err := checkKnownKeys(n, reflect.TypeOf(*s), "resetDeviceEmulation"); err != nil {
			return err
		}
		// A list built by a filter that found nothing must not reset it all.
		if keys := mapValue(n, "keys"); keys != nil {
			if isNull(keys) || keys.Kind == yaml.SequenceNode && len(keys.Content) == 0 {
				return errors.New("resetDeviceEmulation: keys names nothing; leave it out to reset every key")
			}
			if keys.Kind == yaml.SequenceNode && slices.ContainsFunc(keys.Content, isNull) {
				return errors.New("resetDeviceEmulation: keys holds a null")
			}
		}
		if err := n.Decode(s); err != nil {
			return err
		}
		return ValidateEmulationKeys(s.Keys, false)
	}()
	if err != nil {
		return nil, wrapParseError(sourcePath, n.Line, err)
	}
	s.StepType = StepResetDeviceEmulation
	return s, nil
}
