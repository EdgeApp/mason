package flow

// maestro-d: device steps a test needs beyond upstream's: the status bar's
// demo mode, whether the software keyboard is up, the performance samplers,
// the Android display density and iOS Dynamic Type.

import (
	"fmt"
	"strings"
)

// Status bar modes, as setStatusBar names them.
const (
	StatusBarDemo = "demo"
	StatusBarLive = "live"
)

// Sampler kinds, as startSampler and stopSampler name them.
const (
	SamplerCPU    = "cpu"
	SamplerMemory = "memory"
	SamplerFrames = "frames"
)

// SamplerKinds lists the accepted sampler kinds.
var SamplerKinds = []string{SamplerCPU, SamplerMemory, SamplerFrames}

// DefaultStatusBarTime and DefaultStatusBarBattery are what demo mode shows
// when the step names neither.
const (
	DefaultStatusBarTime    = "9:41"
	DefaultStatusBarBattery = 100
)

// SetStatusBarStep puts the status bar into demo mode (a fixed clock, a full battery, full signal, no notifications) or back to live: simctl status_bar on an iOS simulator, System UI demo mode on Android. A physical iPhone, iPad or Apple TV has no override and answers UNSUPPORTED, as do the browser and the computer device; supportsStatusBar(device) in the JavaScript client tells ahead.
type SetStatusBarStep struct {
	BaseStep `yaml:",inline"`
	Mode     string `yaml:"mode"`    // demo or live
	Time     string `yaml:"time"`    // The clock demo mode shows, H:MM (default 9:41)
	Battery  *int   `yaml:"battery"` // The battery level demo mode shows, 0–100 (default 100)
}

// Describe names the mode.
func (s *SetStatusBarStep) Describe() string {
	return fmt.Sprintf("setStatusBar: %s", s.Mode)
}

// EffectiveTime is the clock demo mode shows.
func (s *SetStatusBarStep) EffectiveTime() string {
	if t := strings.TrimSpace(s.Time); t != "" {
		return t
	}
	return DefaultStatusBarTime
}

// EffectiveBattery is the battery level demo mode shows.
func (s *SetStatusBarStep) EffectiveBattery() int {
	if s.Battery != nil {
		return *s.Battery
	}
	return DefaultStatusBarBattery
}

// ValidateStatusBar checks a setStatusBar step's values.
//
// A mode or time that still holds a ${VAR} is checked once the executor
// has expanded it.
func ValidateStatusBar(s *SetStatusBarStep) error {
	switch {
	case s.Mode == StatusBarDemo, s.Mode == StatusBarLive, strings.Contains(s.Mode, "${"):
	default:
		return fmt.Errorf("setStatusBar: mode must be %s or %s, got %q", StatusBarDemo, StatusBarLive, s.Mode)
	}
	if s.Battery != nil && (*s.Battery < 0 || *s.Battery > 100) {
		return fmt.Errorf("setStatusBar: battery must be 0–100, got %d", *s.Battery)
	}
	if t := strings.TrimSpace(s.Time); t != "" && !strings.Contains(t, "${") && !validClock(t) {
		return fmt.Errorf("setStatusBar: time must be H:MM or HH:MM, got %q", s.Time)
	}
	return nil
}

func validClock(t string) bool {
	h, m, ok := strings.Cut(t, ":")
	if !ok || len(h) < 1 || len(h) > 2 || len(m) != 2 {
		return false
	}
	var hh, mm int
	if _, err := fmt.Sscanf(h+" "+m, "%d %d", &hh, &mm); err != nil {
		return false
	}
	return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59
}

// KeyboardVisibleStep reports whether the software keyboard is on screen, as data {visible}, on Android (uiautomator2 and devicelab drivers) and iOS (WebDriverAgent); on Android it adds state (shown, hidden or animating), the keyboard's frame {x, y, width, height} in screen pixels (left out while it is off screen) and bottomInset, the pixels it takes from the bottom of the app window.
type KeyboardVisibleStep struct {
	BaseStep `yaml:",inline"`
}

// StartSamplerStep starts sampling the app's cpu (percent), memory (bytes) or frames (fps) in the background until stopSampler, answering {kind, appId, intervalMs}: all three on Android, cpu and memory on an iOS simulator; anything else answers UNSUPPORTED.
type StartSamplerStep struct {
	BaseStep   `yaml:",inline"`
	Kind       string `yaml:"kind"`       // cpu, memory or frames
	AppID      string `yaml:"appId"`      // The app to sample (default: the session's app)
	IntervalMs int    `yaml:"intervalMs"` // Time between samples in milliseconds (default 1000, at least 100)
}

// Describe names the kind.
func (s *StartSamplerStep) Describe() string { return fmt.Sprintf("startSampler: %s", s.Kind) }

// StopSamplerStep stops a sampler startSampler started and answers {kind, unit, appId, intervalMs, durationMs, count, min, max, mean, samples: [{atMs, value}]}, the same fields on every platform.
type StopSamplerStep struct {
	BaseStep `yaml:",inline"`
	Kind     string `yaml:"kind"` // cpu, memory or frames
}

// Describe names the kind.
func (s *StopSamplerStep) Describe() string { return fmt.Sprintf("stopSampler: %s", s.Kind) }

// DefaultSamplerIntervalMs is a sampler's interval when the step names none.
const DefaultSamplerIntervalMs = 1000

// ValidateSamplerKind checks a sampler step's kind. A kind that still
// holds a ${VAR} is checked once the executor has expanded it.
func ValidateSamplerKind(step, kind string) error {
	if strings.Contains(kind, "${") {
		return nil
	}
	for _, k := range SamplerKinds {
		if kind == k {
			return nil
		}
	}
	return fmt.Errorf("%s: kind must be one of %s, got %q", step, strings.Join(SamplerKinds, ", "), kind)
}

// ValidateStartSampler checks a startSampler step's values.
func ValidateStartSampler(s *StartSamplerStep) error {
	if err := ValidateSamplerKind("startSampler", s.Kind); err != nil {
		return err
	}
	if s.IntervalMs != 0 && s.IntervalMs < 100 {
		return fmt.Errorf("startSampler: intervalMs must be at least 100, got %d", s.IntervalMs)
	}
	return nil
}

// EffectiveIntervalMs is the sampler's interval.
func (s *StartSamplerStep) EffectiveIntervalMs() int {
	if s.IntervalMs > 0 {
		return s.IntervalMs
	}
	return DefaultSamplerIntervalMs
}

// GetMemoryStep reads the memory of an app's or a named process's processes once, without restarting or stopping them, and answers {platform, measure, at, readMs, running, bytes, processes: [{pid, name, appId, bytes, foreground, breakdown}]}: the footprint on iOS and tvOS and their simulators, PSS with its breakdown on Android. appId alone is every process of the app, process alone every process with that name, both the app's processes with that name; with neither, the flow file's own app, else the session's. On Android the renderer of a WebView in the app is not among its processes: read it by its own process name. On a simulator appId is the app's main process alone: read its WebContent processes by name. A target that is not running answers running false.
type GetMemoryStep struct {
	BaseStep `yaml:",inline"`
	AppID    string `yaml:"appId"`   // Bundle id or package (default, when process is not given either: the flow file's own app, else the session's)
	Process  string `yaml:"process"` // Exact process name, e.g. com.apple.WebKit.WebContent
}

// Describe names what is read.
func (s *GetMemoryStep) Describe() string {
	return strings.TrimSuffix("getMemory: "+strings.TrimSpace(s.AppID+" "+s.Process), ": ")
}

// MemoryTarget is one target of startMemorySampler.
type MemoryTarget struct {
	AppID   string `yaml:"appId"`   // Bundle id or package: every process of the app
	Process string `yaml:"process"` // Exact process name; with appId, the app's processes with that name
	Label   string `yaml:"label"`   // The target's name in the samples (default: process, else appId)
}

// StartMemorySamplerStep reads the memory of 1 to 16 targets at an interval, as getMemory does, until stopMemorySampler, and answers {platform, measure, intervalMs, startedAt, targets}. The sampler belongs to the device and its lease, not to the driver session: it goes on through a detach and an attach, and ends with the lease. One runs per device; a start replaces a stopped one and its readings. One that a flow of `test` starts ends with that flow.
type StartMemorySamplerStep struct {
	BaseStep   `yaml:",inline"`
	Targets    []MemoryTarget `yaml:"targets"`    // What to read: 1 to 16 of {appId, process, label}
	IntervalMs int            `yaml:"intervalMs"` // Milliseconds from one reading to the next (default 1000, 1000 to 60000)
}

// DefaultMemoryIntervalMs is startMemorySampler's interval.
const DefaultMemoryIntervalMs = 1000

// GetMemorySamplesStep answers the memory sampler's readings after since, oldest first, as {samples: [{seq, at, readMs, targets: {label: {bytes, processes}}} or {seq, at, error}], next, more, running, dropped}, while it goes on and after it stopped. next is the since that reads on from here.
type GetMemorySamplesStep struct {
	BaseStep `yaml:",inline"`
	Since    int64 `yaml:"since"` // Answer the readings after this sequence number (default 0: from the oldest kept)
	Limit    int   `yaml:"limit"` // At most this many readings (default 500, at most 5000)
}

// Bounds of getMemorySamples' limit.
const (
	DefaultMemorySamples = 500
	MaxMemorySamples     = 5000
)

// StopMemorySamplerStep ends the memory sampler and answers its summary: {measure, startedAt, intervalMs, running, endedBy, readings, failed, dropped, longestGapMs, targets: {label: {count, partial, absent, restarts, min, max, mean, first, last}}}. The readings stay readable with getMemorySamples until the next start or the lease's end, and stopping again answers the same.
type StopMemorySamplerStep struct {
	BaseStep `yaml:",inline"`
}

// SetDisplayDensityStep sets an Android device's display density (wm density), in dots per inch, until resetDisplayDensity or the end of the session, which resets it. Both Android drivers (uiautomator2 and devicelab) run it over adb; iOS, the browser, the computer device and Appium answer UNSUPPORTED.
type SetDisplayDensityStep struct {
	BaseStep `yaml:",inline"`
	Density  string `yaml:"density"` // Dots per inch, a whole number from 72 to 1000 (e.g. 420); ${VAR} allowed
}

// Describe names the density.
func (s *SetDisplayDensityStep) Describe() string { return "setDisplayDensity: " + s.Density }

// ResetDisplayDensityStep puts an Android device's display density back to its physical one (wm density reset).
type ResetDisplayDensityStep struct {
	BaseStep `yaml:",inline"`
}

// Display densities setDisplayDensity accepts, in dots per inch.
const (
	MinDisplayDensity = 72
	MaxDisplayDensity = 1000
)

// ValidateDisplayDensity checks a setDisplayDensity value. One that still
// holds a ${VAR} is checked once the executor has expanded it.
func ValidateDisplayDensity(v string) error {
	if strings.Contains(v, "${") {
		return nil
	}
	_, err := ParseDisplayDensity(v)
	return err
}

// ParseDisplayDensity reads an expanded setDisplayDensity value.
func ParseDisplayDensity(v string) (int, error) {
	var dpi int
	t := strings.TrimSpace(v)
	if _, err := fmt.Sscanf(t, "%d", &dpi); err != nil || fmt.Sprint(dpi) != t {
		return 0, fmt.Errorf("setDisplayDensity: density must be a whole number of dots per inch, got %q", v)
	}
	if dpi < MinDisplayDensity || dpi > MaxDisplayDensity {
		return 0, fmt.Errorf("setDisplayDensity: density must be %d–%d, got %d", MinDisplayDensity, MaxDisplayDensity, dpi)
	}
	return dpi, nil
}

// SetTextSizeStep sets iOS Dynamic Type until resetTextSize or the end of the session: on a simulator for the whole simulator (simctl ui content_size), on a physical iPhone for the app under test, which is relaunched with -UIPreferredContentSizeCategoryName. It answers {size, previous, scope, appId?}, scope simulator or app. Android, the browser, the computer device and tvOS answer UNSUPPORTED.
type SetTextSizeStep struct {
	BaseStep `yaml:",inline"`
	Size     string `yaml:"size"`  // extraSmall, small, medium, large, extraLarge, extraExtraLarge, extraExtraExtraLarge, accessibilityMedium, accessibilityLarge, accessibilityExtraLarge, accessibilityExtraExtraLarge, accessibilityExtraExtraExtraLarge, or default (large); ${VAR} allowed
	AppID    string `yaml:"appId"` // Physical iPhone: the app to relaunch at the size (default: the app the session last launched)
}

// Describe names the size.
func (s *SetTextSizeStep) Describe() string { return "setTextSize: " + s.Size }

// ResetTextSizeStep puts iOS Dynamic Type back to the size before setTextSize: a simulator's starting size, or on a physical iPhone the device's own size, relaunching the app without the launch argument.
type ResetTextSizeStep struct {
	BaseStep `yaml:",inline"`
}

// TextSizeDefault is the setTextSize size that stands for large, iOS's own default.
const TextSizeDefault = "default"

// TextSizeNames lists the Dynamic Type sizes setTextSize accepts, smallest
// first (core.ParseTextSize maps each to its simctl and UIKit values).
var TextSizeNames = []string{
	"extraSmall", "small", "medium", "large", "extraLarge", "extraExtraLarge", "extraExtraExtraLarge",
	"accessibilityMedium", "accessibilityLarge", "accessibilityExtraLarge", "accessibilityExtraExtraLarge", "accessibilityExtraExtraExtraLarge",
}

// ValidateTextSize checks a setTextSize size. One that still holds a ${VAR}
// is checked once the executor has expanded it.
func ValidateTextSize(v string) error {
	if strings.Contains(v, "${") {
		return nil
	}
	t := strings.TrimSpace(v)
	if t == TextSizeDefault {
		return nil
	}
	for _, n := range TextSizeNames {
		if t == n {
			return nil
		}
	}
	return fmt.Errorf("setTextSize: size must be default or one of %s, got %q", strings.Join(TextSizeNames, ", "), v)
}

// AIThresholds overrides the AI checks' stopping points. Each is optional.
type AIThresholds struct {
	// JevPass is the noul at or above which Jev's answer passes (default 0.7).
	JevPass *float64 `yaml:"jevPass" json:"jevPass,omitempty"`
	// JevFail is the noul at or below which Jev's answer fails (default 0.3).
	JevFail *float64 `yaml:"jevFail" json:"jevFail,omitempty"`
	// Haiku, Sonnet and Opus are the confidence each model's pass or fail
	// needs to stop the waterfall (default 0.7 each). A value above 1
	// never stops there.
	Haiku  *float64 `yaml:"haiku" json:"haiku,omitempty"`
	Sonnet *float64 `yaml:"sonnet" json:"sonnet,omitempty"`
	Opus   *float64 `yaml:"opus" json:"opus,omitempty"`
}

// AIOptions are the options both AI checks take.
type AIOptions struct {
	// The most the check may spend, in US dollars: the waterfall stops
	// before a call that would pass it and answers unsure (0 = no limit of
	// the caller's own; a daemon spending its own keys caps it at its
	// maxBudgetUsdPerCall).
	BudgetUSD float64 `yaml:"budgetUsd"`
	// Stopping points: jevPass (default 0.7), jevFail (0.3), haiku, sonnet
	// and opus (0.7 each); a value above 1 never stops there.
	Thresholds *AIThresholds `yaml:"thresholds"`
}

// ValidateAIOptions checks an AI check's options.
func ValidateAIOptions(step string, o AIOptions) error {
	if o.BudgetUSD < 0 {
		return fmt.Errorf("%s: budgetUsd must not be negative, got %v", step, o.BudgetUSD)
	}
	if t := o.Thresholds; t != nil {
		for name, v := range map[string]*float64{"jevPass": t.JevPass, "jevFail": t.JevFail, "haiku": t.Haiku, "sonnet": t.Sonnet, "opus": t.Opus} {
			if v != nil && *v < 0 {
				return fmt.Errorf("%s: thresholds.%s must not be negative, got %v", step, name, *v)
			}
		}
	}
	return nil
}
