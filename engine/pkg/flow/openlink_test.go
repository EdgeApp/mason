package flow

import "testing"

func TestOpenLinkAndroidPackage(t *testing.T) {
	yes := true
	for _, tt := range []struct {
		name         string
		step         OpenLinkStep
		wantPkg      string
		wantExplicit bool
	}{
		{"appId on custom scheme", OpenLinkStep{Link: "edge://x", AppID: "co.a", DefaultAppID: "co.d"}, "co.a", true},
		{"appId on https", OpenLinkStep{Link: "https://x", AppID: "co.a"}, "co.a", true},
		{"appId with browser", OpenLinkStep{Link: "edge://x", AppID: "co.a", Browser: &yes}, "co.a", true},
		{"default on custom scheme", OpenLinkStep{Link: "edge://x", DefaultAppID: "co.d"}, "co.d", false},
		{"default on upper-case scheme", OpenLinkStep{Link: "EDGE://x", DefaultAppID: "co.d"}, "co.d", false},
		{"default on http", OpenLinkStep{Link: "http://x", DefaultAppID: "co.d"}, "", false},
		{"default on upper-case https", OpenLinkStep{Link: "HTTPS://x", DefaultAppID: "co.d"}, "", false},
		{"default on no scheme", OpenLinkStep{Link: "example.com/x", DefaultAppID: "co.d"}, "", false},
		{"default with browser", OpenLinkStep{Link: "edge://x", DefaultAppID: "co.d", Browser: &yes}, "", false},
		{"default on unparsable link", OpenLinkStep{Link: "edge://x/%zz", DefaultAppID: "co.d"}, "co.d", false},
		{"default on space in host", OpenLinkStep{Link: "edge://pa th/x", DefaultAppID: "co.d"}, "co.d", false},
		{"default on unparsable https", OpenLinkStep{Link: "https://x/%zz", DefaultAppID: "co.d"}, "", false},
		{"default on bad scheme", OpenLinkStep{Link: "1edge://x", DefaultAppID: "co.d"}, "", false},
		{"no appId, no default", OpenLinkStep{Link: "edge://x"}, "", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			pkg, explicit := tt.step.AndroidPackage()
			if pkg != tt.wantPkg || explicit != tt.wantExplicit {
				t.Errorf("AndroidPackage() = (%q, %v), want (%q, %v)", pkg, explicit, tt.wantPkg, tt.wantExplicit)
			}
		})
	}
}

func TestParseOpenLinkAppID(t *testing.T) {
	yaml := `appId: co.flow
---
- openLink:
    link: edge://x
    appId: co.a
- openLink:
    link: edge://y
    defaultAppId: co.evil
`
	f, err := Parse([]byte(yaml), "test.yaml")
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	first, ok := f.Steps[0].(*OpenLinkStep)
	if !ok {
		t.Fatalf("step 0 is %T, want *OpenLinkStep", f.Steps[0])
	}
	if first.Link != "edge://x" || first.AppID != "co.a" || first.DefaultAppID != "" {
		t.Errorf("step 0 = %+v, want link edge://x, appId co.a, no default", *first)
	}
	second := f.Steps[1].(*OpenLinkStep)
	if second.DefaultAppID != "" {
		t.Errorf("a defaultAppId key set DefaultAppID to %q", second.DefaultAppID)
	}
}
