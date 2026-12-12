package jsengine

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// sec-injection.1: a host-restricted engine's http refuses the host's
// loopback by address and by name, and a link-local metadata address;
// an unrestricted engine reaches the loopback server as before.
func TestHTTPHostRestricted(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("loopback service"))
	}))
	defer srv.Close()
	port := srv.URL[strings.LastIndex(srv.URL, ":")+1:]

	e := New()
	defer e.Close()
	if v, err := e.Eval(`http.get('http://127.0.0.1:` + port + `/').body`); err != nil || v != "loopback service" {
		t.Fatalf("an unrestricted engine: %v, %v", v, err)
	}
	e.SetHostRestricted(true)
	if !e.HostRestricted() {
		t.Fatal("HostRestricted is off")
	}
	for _, u := range []string{"http://127.0.0.1:" + port + "/", "http://localhost:" + port + "/", "http://169.254.169.254/latest/meta-data/"} {
		v, err := e.Eval(`http.get('` + u + `').body`)
		if err == nil || !strings.Contains(err.Error(), "refused") {
			t.Errorf("%s: %v, %v", u, v, err)
		}
	}
	e.SetHostRestricted(false)
	if v, err := e.Eval(`http.post('http://127.0.0.1:` + port + `/', {body: 'x'}).status`); err != nil || v != int64(200) {
		t.Fatalf("restriction lifted: %v, %v", v, err)
	}
}
