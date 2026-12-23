package daemon

import (
	"reflect"
	"slices"
	"testing"
)

var (
	genericBrowser = DeviceInfo{ID: "browser-generic-1", Platform: "web", Kind: BrowserKind, Name: "Chrome Generic 1"}
	gpuBrowser     = DeviceInfo{ID: "browser-gpu-1", Platform: "web", Kind: BrowserKind, Features: []string{"gpu"}}
	videoBrowser   = DeviceInfo{ID: "browser-video-1", Platform: "web", Kind: BrowserKind, Features: []string{"gpu", "videoDecode"}}
	hevcBrowser    = DeviceInfo{ID: "browser-hevc-1", Platform: "web", Kind: BrowserKind, Features: []string{"gpu", "videoDecode", "hevc"}}
	phone          = DeviceInfo{ID: "phone-1", Platform: "android", Kind: "device"}
	computer       = DeviceInfo{ID: ComputerID, Platform: ComputerPlatform, Kind: ComputerKind}
)

func matching(sel LeaseSelector) []string {
	var out []string
	for _, d := range []DeviceInfo{genericBrowser, gpuBrowser, videoBrowser, hevcBrowser, phone, computer} {
		if sel.Matches(d) {
			out = append(out, d.ID)
		}
	}
	return out
}

// U12: features pick browsers that offer every one of them; a selector
// that names no platform, kind, name or features never lands on one.
func TestLeaseSelector_Features(t *testing.T) {
	for _, tc := range []struct {
		sel  LeaseSelector
		want []string
	}{
		{LeaseSelector{Platform: "web", Features: []string{"gpu"}}, []string{"browser-gpu-1", "browser-video-1", "browser-hevc-1"}},
		{LeaseSelector{Features: []string{"gpu"}}, []string{"browser-gpu-1", "browser-video-1", "browser-hevc-1"}},
		{LeaseSelector{Features: []string{"hevc"}}, []string{"browser-hevc-1"}},
		{LeaseSelector{Features: []string{"videoDecode", "gpu"}}, []string{"browser-video-1", "browser-hevc-1"}},
		{LeaseSelector{Features: []string{"GPU"}}, nil},
		{LeaseSelector{}, []string{"phone-1"}},
		{LeaseSelector{Kind: "emulator"}, nil},
		{LeaseSelector{Platform: "web"}, []string{"browser-generic-1", "browser-gpu-1", "browser-video-1", "browser-hevc-1"}},
		{LeaseSelector{Kind: "browser"}, []string{"browser-generic-1", "browser-gpu-1", "browser-video-1", "browser-hevc-1"}},
		{LeaseSelector{Name: "Chrome Generic 1"}, []string{"browser-generic-1"}},
	} {
		if got := matching(tc.sel); !slices.Equal(got, tc.want) {
			t.Errorf("%s matches %v, want %v", tc.sel, got, tc.want)
		}
	}
	if s := (LeaseSelector{Platform: "web", Features: []string{"gpu", "hevc"}}).String(); s != "{platform=web features=gpu,hevc}" {
		t.Fatalf("String() = %s", s)
	}
}

// U21: IsZero names every field but WaitSec, which picks no device, and
// WithoutPlatform clears only the platform.
func TestLeaseSelector_IsZero(t *testing.T) {
	if !(LeaseSelector{}).IsZero() || (LeaseSelector{Features: []string{"gpu"}}).IsZero() {
		t.Fatal("IsZero")
	}
	wait := 0
	if !(LeaseSelector{WaitSec: &wait}).IsZero() {
		t.Fatal("IsZero with WaitSec set")
	}
	v := reflect.ValueOf(&LeaseSelector{}).Elem()
	for i := range v.NumField() {
		if v.Type().Field(i).Name == "WaitSec" {
			continue
		}
		var sel LeaseSelector
		f := reflect.ValueOf(&sel).Elem().Field(i)
		switch f.Kind() {
		case reflect.String:
			f.SetString("x")
		case reflect.Bool:
			f.SetBool(true)
		case reflect.Slice:
			f.Set(reflect.ValueOf([]string{"x"}))
		}
		if sel.IsZero() {
			t.Errorf("IsZero with %s set", v.Type().Field(i).Name)
		}
	}
	if !(LeaseSelector{Platform: "web"}).WithoutPlatform().IsZero() {
		t.Fatal("WithoutPlatform")
	}
}

func TestBrowserHelpers(t *testing.T) {
	if !IsBrowser(gpuBrowser) || IsBrowser(phone) || !IsBrowserID("browser-gpu-1") || IsBrowserID("web-1") {
		t.Fatal("IsBrowser / IsBrowserID")
	}
	in := AttachConfig{Platform: "android", Driver: "uiautomator2", Extra: map[string]any{"windowSize": "800x600", "headed": true}}
	out := BrowserAttach{Binary: "/opt/chrome", GPU: "on", GPUBackend: []string{"--use-angle=metal"}, UserDataDir: "/tmp/p"}.Apply(in)
	if out.Platform != "web" || out.Driver != "cdp" || out.Extra["browser"] != "/opt/chrome" || out.Extra["headed"] != false ||
		out.Extra["gpu"] != "on" || !reflect.DeepEqual(out.Extra["gpuBackend"], []any{"--use-angle=metal"}) ||
		out.Extra["userDataDir"] != "/tmp/p" || out.Extra["windowSize"] != "800x600" {
		t.Fatalf("Apply: %+v", out)
	}
	if in.Extra["headed"] != true || in.Platform != "android" {
		t.Fatal("Apply wrote the caller's config")
	}
}
