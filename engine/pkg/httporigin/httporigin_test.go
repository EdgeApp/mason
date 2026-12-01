package httporigin

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestOf(t *testing.T) {
	for raw, want := range map[string]string{
		"https://Example.COM":         "https://example.com",
		"https://example.com:443/a?b": "https://example.com",
		"http://example.com:80":       "http://example.com",
		"https://example.com:8443":    "https://example.com:8443",
		"http://[::1]:9300/x":         "http://[::1]:9300",
	} {
		if got, err := Of(raw); err != nil || got != want {
			t.Errorf("Of(%q) = %q, %v; want %q", raw, got, err, want)
		}
	}
	for _, raw := range []string{"ftp://example.com", "example.com", "https://", "::"} {
		if got, err := Of(raw); err == nil {
			t.Errorf("Of(%q) = %q, want an error", raw, got)
		}
	}
}

func TestSameOnly(t *testing.T) {
	check := SameOnly("https://example.com:8443")
	req := func(raw string) *http.Request {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Request{URL: u}
	}
	if err := check(req("https://EXAMPLE.com:8443/next"), make([]*http.Request, 1)); err != nil {
		t.Errorf("same origin: %v", err)
	}
	for _, raw := range []string{"http://example.com:8443/next", "https://example.com/next", "https://example.org:8443/next"} {
		if err := check(req(raw), make([]*http.Request, 1)); err == nil || !strings.Contains(err.Error(), "refusing a redirect to "+raw+", another origin") {
			t.Errorf("%s: %v", raw, err)
		}
	}
	if err := check(req("https://example.com:8443/next"), make([]*http.Request, MaxRedirects)); err != ErrTooManyRedirects {
		t.Errorf("past the cap: %v", err)
	}
}
