package core

import (
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestTextSizes_EveryNameMapsToSimctlAndUIKit(t *testing.T) {
	want := map[string][2]string{
		"extraSmall":                        {"extra-small", "UICTContentSizeCategoryXS"},
		"small":                             {"small", "UICTContentSizeCategoryS"},
		"medium":                            {"medium", "UICTContentSizeCategoryM"},
		"large":                             {"large", "UICTContentSizeCategoryL"},
		"extraLarge":                        {"extra-large", "UICTContentSizeCategoryXL"},
		"extraExtraLarge":                   {"extra-extra-large", "UICTContentSizeCategoryXXL"},
		"extraExtraExtraLarge":              {"extra-extra-extra-large", "UICTContentSizeCategoryXXXL"},
		"accessibilityMedium":               {"accessibility-medium", "UICTContentSizeCategoryAccessibilityM"},
		"accessibilityLarge":                {"accessibility-large", "UICTContentSizeCategoryAccessibilityL"},
		"accessibilityExtraLarge":           {"accessibility-extra-large", "UICTContentSizeCategoryAccessibilityXL"},
		"accessibilityExtraExtraLarge":      {"accessibility-extra-extra-large", "UICTContentSizeCategoryAccessibilityXXL"},
		"accessibilityExtraExtraExtraLarge": {"accessibility-extra-extra-extra-large", "UICTContentSizeCategoryAccessibilityXXXL"},
	}
	sizes := TextSizes()
	if len(sizes) != len(want) || len(flow.TextSizeNames) != len(want) {
		t.Fatalf("%d sizes, %d flow names, want %d", len(sizes), len(flow.TextSizeNames), len(want))
	}
	for i, name := range flow.TextSizeNames {
		if sizes[i].Name != name {
			t.Errorf("size %d = %s, flow names %s", i, sizes[i].Name, name)
		}
		s, err := ParseTextSize(name)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if w := want[name]; s.Simctl != w[0] || s.Category != w[1] {
			t.Errorf("%s = %+v, want %v", name, s, w)
		}
		back, err := TextSizeFromSimctl(s.Simctl + "\n")
		if err != nil || back != s {
			t.Errorf("TextSizeFromSimctl(%s) = %+v, %v", s.Simctl, back, err)
		}
	}
}

func TestParseTextSize_DefaultAndUnknown(t *testing.T) {
	if s, err := ParseTextSize(" default "); err != nil || s.Name != "large" {
		t.Errorf("default = %+v, %v", s, err)
	}
	for _, v := range []string{"", "huge", "Large", "${SIZE}", "accessibility-large"} {
		if _, err := ParseTextSize(v); err == nil || !strings.Contains(err.Error(), "accessibilityExtraExtraExtraLarge") {
			t.Errorf("ParseTextSize(%q) = %v", v, err)
		}
	}
	// An iOS 26 simulator reads small and extra-small back capitalised.
	for v, want := range map[string]string{"Small\n": "small", "extra-Small\n": "extraSmall", "Accessibility-Large": "accessibilityLarge"} {
		if s, err := TextSizeFromSimctl(v); err != nil || s.Name != want {
			t.Errorf("TextSizeFromSimctl(%q) = %+v, %v, want %s", v, s, err, want)
		}
	}
	if _, err := TextSizeFromSimctl("unknown"); err == nil || !strings.Contains(err.Error(), `"unknown"`) {
		t.Errorf("TextSizeFromSimctl(unknown) = %v", err)
	}
}

func TestTextSizeResult_Data(t *testing.T) {
	d := TextSizeResult{Size: "small", Previous: "large", Scope: TextSizeScopeSimulator}.Data()
	if len(d) != 3 || d["size"] != "small" || d["previous"] != "large" || d["scope"] != "simulator" {
		t.Errorf("simulator data = %v", d)
	}
	d = TextSizeResult{Size: "accessibilityLarge", Previous: TextSizeDevice, Scope: TextSizeScopeApp, AppID: "com.example.app"}.Data()
	if d["appId"] != "com.example.app" || d["previous"] != "device" {
		t.Errorf("app data = %v", d)
	}
	if (&UsageError{Msg: "m"}).Error() != "m" {
		t.Error("UsageError message")
	}
}
