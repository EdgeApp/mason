package core

// maestro-d: setTextSize and resetTextSize, iOS Dynamic Type. A simulator
// takes the size for the whole simulator (simctl ui content_size); a
// physical iPhone takes it per app, as the launch argument
// -UIPreferredContentSizeCategoryName of the app under test.

import (
	"fmt"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// TextSize is one Dynamic Type size: its name in a flow, its value for
// simctl ui content_size and its UIKit content size category.
type TextSize struct {
	Name     string
	Simctl   string
	Category string
}

// textSizes holds every size setTextSize accepts, smallest first, in the
// order of flow.TextSizeNames.
var textSizes = []TextSize{
	{"extraSmall", "extra-small", "UICTContentSizeCategoryXS"},
	{"small", "small", "UICTContentSizeCategoryS"},
	{"medium", "medium", "UICTContentSizeCategoryM"},
	{"large", "large", "UICTContentSizeCategoryL"},
	{"extraLarge", "extra-large", "UICTContentSizeCategoryXL"},
	{"extraExtraLarge", "extra-extra-large", "UICTContentSizeCategoryXXL"},
	{"extraExtraExtraLarge", "extra-extra-extra-large", "UICTContentSizeCategoryXXXL"},
	{"accessibilityMedium", "accessibility-medium", "UICTContentSizeCategoryAccessibilityM"},
	{"accessibilityLarge", "accessibility-large", "UICTContentSizeCategoryAccessibilityL"},
	{"accessibilityExtraLarge", "accessibility-extra-large", "UICTContentSizeCategoryAccessibilityXL"},
	{"accessibilityExtraExtraLarge", "accessibility-extra-extra-large", "UICTContentSizeCategoryAccessibilityXXL"},
	{"accessibilityExtraExtraExtraLarge", "accessibility-extra-extra-extra-large", "UICTContentSizeCategoryAccessibilityXXXL"},
}

// TextSizes lists every size setTextSize accepts, smallest first.
func TextSizes() []TextSize { return append([]TextSize(nil), textSizes...) }

// ParseTextSize reads an expanded setTextSize size: one of the twelve
// names, or default, which is large.
func ParseTextSize(v string) (TextSize, error) {
	name := strings.TrimSpace(v)
	if name == flow.TextSizeDefault {
		name = "large"
	}
	for _, s := range textSizes {
		if s.Name == name {
			return s, nil
		}
	}
	return TextSize{}, fmt.Errorf("setTextSize: size must be default or one of %s, got %q", strings.Join(flow.TextSizeNames, ", "), v)
}

// TextSizeFromSimctl reads a simctl ui content_size value. Case does not
// count: an iOS 26 simulator answers Small and extra-Small for the small and
// extra-small it was set to.
func TextSizeFromSimctl(v string) (TextSize, error) {
	v = strings.TrimSpace(v)
	for _, s := range textSizes {
		if strings.EqualFold(s.Simctl, v) {
			return s, nil
		}
	}
	return TextSize{}, fmt.Errorf("simctl ui content_size answered %q, which is not a Dynamic Type size", v)
}

// Text size scopes, as a TextSizeResult names them.
const (
	TextSizeScopeSimulator = "simulator" // the whole simulator (simctl)
	TextSizeScopeApp       = "app"       // the app under test (its launch argument)
)

// TextSizeDevice is a physical iPhone's size when no setTextSize applies:
// the size the device's own Settings give the app.
const TextSizeDevice = "device"

// TextSizeLaunchArgument is the launch argument a physical iPhone's app
// takes its size from.
const TextSizeLaunchArgument = "-UIPreferredContentSizeCategoryName"

// TextSizeResult is what setTextSize and resetTextSize answer: the size now
// in effect, the one before, where it applies and, for an app, which app.
type TextSizeResult struct {
	Size     string
	Previous string
	Scope    string
	AppID    string
}

// Data is the result as the step's data.
func (r TextSizeResult) Data() map[string]any {
	d := map[string]any{"size": r.Size, "previous": r.Previous, "scope": r.Scope}
	if r.AppID != "" {
		d["appId"] = r.AppID
	}
	return d
}

// TextSizeController is a driver that can set iOS Dynamic Type (the
// WebDriverAgent driver). The executor runs setTextSize and resetTextSize
// through it and calls EndTextSize when a session that set a size ends.
type TextSizeController interface {
	// SetTextSize sets size for the device (a simulator) or for appID, or
	// the app the session last launched (a physical iPhone).
	SetTextSize(size TextSize, appID string) (TextSizeResult, error)
	// ResetTextSize goes back to the size the device had before the
	// first SetTextSize.
	ResetTextSize() (TextSizeResult, error)
	// EndTextSize undoes the size at the session's end, quickly and
	// without relaunching anything.
	EndTextSize() error
}

// UsageError is a step a driver refuses for how it was called, not for a
// device failure. The daemon answers it with USAGE.
type UsageError struct{ Msg string }

func (e *UsageError) Error() string { return e.Msg }
