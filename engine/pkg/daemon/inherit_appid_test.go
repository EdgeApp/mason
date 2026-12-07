package daemon

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestInheritSuiteApp(t *testing.T) {
	for _, tt := range []struct {
		name             string
		cfg              flow.Config
		appID, url       string
		wantApp, wantURL string
	}{
		{"app id", flow.Config{}, "co.a", "", "co.a", ""},
		{"url", flow.Config{}, "", "https://example.com", "", "https://example.com"},
		{"url without a scheme", flow.Config{}, "", "localhost:3000", "", "localhost:3000"},
		{"url as sent with the old defaultAppId", flow.Config{}, "https://example.com", "https://example.com", "", "https://example.com"},
		{"old client url in defaultAppId alone", flow.Config{}, "https://example.com", "", "https://example.com", ""},
		{"app id and url", flow.Config{}, "co.a", "https://example.com", "co.a", "https://example.com"},
		{"none", flow.Config{}, "", "", "", ""},
		{"own appId kept", flow.Config{AppID: "co.b"}, "co.a", "", "co.b", ""},
		{"own url kept", flow.Config{URL: "https://own"}, "co.a", "", "", "https://own"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c := tt.cfg
			inheritSuiteApp(&c, tt.appID, tt.url)
			if c.AppID != tt.wantApp || c.URL != tt.wantURL {
				t.Errorf("appId %q url %q, want %q %q", c.AppID, c.URL, tt.wantApp, tt.wantURL)
			}
		})
	}
}
