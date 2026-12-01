package tlspin

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCheck(t *testing.T) {
	good := "sha256//" + strings.Repeat("A", 43) + "="
	if err := Check(good); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "p", "sha256//" + strings.Repeat("A", 43), "sha1//" + strings.Repeat("A", 43) + "="} {
		if Check(bad) == nil {
			t.Errorf("%q passed", bad)
		}
	}
}

// The pin is the only trust: the server's own key passes, another fails
// with ErrMismatch, and an origin that is not https is refused.
func TestConfig(t *testing.T) {
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "ok")
	}))
	defer hs.Close()
	get := func(pin string) error {
		cfg, err := Config(hs.URL, pin)
		if err != nil {
			return err
		}
		c := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}}
		res, err := c.Get(hs.URL)
		if err == nil {
			res.Body.Close()
		}
		return err
	}
	if err := get(Of(hs.Certificate().RawSubjectPublicKeyInfo)); err != nil {
		t.Fatalf("own pin: %v", err)
	}
	if err := get("sha256//" + strings.Repeat("A", 43) + "="); !errors.Is(err, ErrMismatch) {
		t.Fatalf("another pin: %v", err)
	}
	pin := Of(hs.Certificate().RawSubjectPublicKeyInfo)
	for _, origin := range []string{"http://127.0.0.1:1", "127.0.0.1:1", "://x"} {
		if _, err := Config(origin, pin); err == nil || !strings.Contains(err.Error(), "a pin needs an https origin, not "+origin) {
			t.Errorf("%s: %v", origin, err)
		}
	}
	if _, err := Config(hs.URL, "nope"); err == nil || !strings.Contains(err.Error(), "expected a pin like") {
		t.Errorf("a malformed pin: %v", err)
	}
	if cfg, _ := Config(hs.URL, pin); cfg.MinVersion != tls.VersionTLS12 {
		t.Errorf("MinVersion %x", cfg.MinVersion)
	}
}
