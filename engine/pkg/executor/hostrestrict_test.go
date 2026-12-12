package executor

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
)

// loopbackService is a server on the host's loopback, as a phone's
// WebDriverAgent port is; its body is what a script that reached it reads.
func loopbackService(t *testing.T) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("loopback service"))
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/"
}

// sec-injection.1: a session's JavaScript http reaches the host's
// loopback for a local caller and for a remote caller with AllowShell,
// and not for a remote caller without it: in evalScript, inline
// runScript, ${…} in a step field and EvalAs (the daemon's /eval).
func TestSession_HTTPHostRestrictedByCaller(t *testing.T) {
	url := loopbackService(t)
	get := `http.get('` + url + `').body`
	s, _ := newTestSession(t, SessionConfig{}, mock.Config{})
	for name, p := range map[string]*CallerPolicy{
		"local":             {},
		"remote":            {Remote: true},
		"remote with shell": {Remote: true, AllowShell: true},
	} {
		ctx := WithCallerPolicy(context.Background(), p)
		want := name != "remote"
		steps := map[string]string{
			"evalScript": `{"evalScript": "${output.got = ` + get + `}"}`,
			"runScript":  `{"runScript": "output.got = ` + get + `"}`,
			"${…}":       `{"assertTrue": "${` + get + ` == 'loopback service'}"}`,
		}
		for kind, step := range steps {
			s.SetVar("got", "")
			out := s.Execute(ctx, mustStep(t, step))
			reached := out.Success
			if kind != "${…}" {
				reached = s.Vars()["got"] == "loopback service"
			}
			if reached != want {
				t.Errorf("%s caller's %s reached the loopback service: %v (%+v)", name, kind, reached, out.Error)
			}
		}
		v, err := s.EvalAs(ctx, get)
		if reached := err == nil && v == "loopback service"; reached != want {
			t.Errorf("%s caller's eval reached the loopback service: %v, %v", name, v, err)
		} else if !want && !strings.Contains(err.Error(), "refused") {
			t.Errorf("%s caller's eval error: %v", name, err)
		}
	}
	// A call that installs no policy keeps the session's own setting.
	if v, err := s.Eval(get); err != nil || v != "loopback service" {
		t.Fatalf("a local session's eval: %v, %v", v, err)
	}
}

// A session a remote caller without shell permission attached
// (HostRestricted) refuses the host outside any call: the attach's ${…}
// expansion and an eval with no policy. A local caller's call on it
// reaches the host as a local caller does.
func TestSession_HTTPHostRestrictedSession(t *testing.T) {
	url := loopbackService(t)
	get := `http.get('` + url + `').body`
	s, _ := newTestSession(t, SessionConfig{AppID: "${" + get + "}", HostRestricted: true}, mock.Config{})
	if got := s.Vars()["APP_ID"]; got == "loopback service" {
		t.Fatalf("the attach's appId reached the loopback service: %q", got)
	}
	if v, err := s.Eval(get); err == nil {
		t.Fatalf("an eval with no policy reached the loopback service: %v", v)
	}
	if v, err := s.EvalAs(WithCallerPolicy(context.Background(), &CallerPolicy{}), get); err != nil || v != "loopback service" {
		t.Fatalf("a local caller's eval: %v, %v", v, err)
	}
	if v, err := s.Eval(get); err == nil {
		t.Fatalf("the session's restriction was not restored: %v", v)
	}
}
