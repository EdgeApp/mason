package daemon

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMissingCall_NamesBothVersions(t *testing.T) {
	for i, c := range []struct{ mason, client, note string }{
		{"", "2.11.1", ""},
		{"2.17.0", "", " (this node runs Mason 2.17.0)"},
		{"2.17.0", "banana", " (this node runs Mason 2.17.0)"},
		{"2.17.0", "2.11.1", " (this node runs Mason 2.17.0; the client is mason 2.11.1)"},
	} {
		var n int32
		s := New(Config{Name: fmt.Sprintf("missing-%d", i), MasonVersion: c.mason}, testDeps(&n, 0))
		h := s.Handler()
		ask := func(path, body string) (int, string) {
			req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set(HeaderMasonCLIVersion, c.client)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			var msg string
			RewriteRefusal(rec.Body.Bytes(), func(m string) string { msg = m; return m })
			return rec.Code, msg
		}
		if code, msg := ask("/v1/example", ""); code != 400 || msg != "no route for POST /v1/example"+c.note {
			t.Errorf("%+v: a route: %d %s", c, code, msg)
		}
		if code, body := ask("/v1/devices/d1/attach", `{"platform":"mock"}`); code != 200 {
			t.Fatalf("attach: %d %s", code, body)
		}
		if code, msg := ask("/v1/devices/d1/commands/example", "{}"); code != 400 || !strings.HasPrefix(msg, "unknown command ") || !strings.HasSuffix(msg, c.note) ||
			(c.note == "" && strings.Contains(msg, "Mason")) {
			t.Errorf("%+v: a command: %d %s", c, code, msg)
		}
		s.Shutdown("test done")
	}
}

func TestRewriteRefusal(t *testing.T) {
	add := func(s string) string { return s + " <&>" }
	for in, want := range map[string]string{
		`{"error":"a"}`: `{"error":"a <&>"}`,
		"{ \"x\": [1, {\"error\": \"no\"}],\n  \"error\" : { \"code\": 1, \"message\" : \"é\\n\" , \"z\":2 } }\n": "{ \"x\": [1, {\"error\": \"no\"}],\n  \"error\" : { \"code\": 1, \"message\" : \"é\\n <&>\" , \"z\":2 } }\n",
	} {
		if got := string(RewriteRefusal([]byte(in), add)); got != want {
			t.Errorf("%s: %s", in, got)
		}
	}
	for _, same := range []string{``, `Not found`, `[]`, `{}`, `{"error":5}`, `{"error":{}}`, `{"error":{"message":5}}`, `{"error":`, `{"a":1`, `{"message":"a"}`} {
		if got := string(RewriteRefusal([]byte(same), add)); got != same {
			t.Errorf("%s became %s", same, got)
		}
	}
	if got := string(RewriteRefusal([]byte(`{"error":"\u0061"}`), func(s string) string { return s })); got != `{"error":"\u0061"}` {
		t.Errorf("an unchanged message was encoded again: %s", got)
	}
}

func TestPeekRefusal(t *testing.T) {
	broken := errors.New("broke off")
	for _, c := range []struct {
		name string
		body io.Reader
		size int
		err  error
	}{
		{"at the limit", strings.NewReader(strings.Repeat("a", MissingBodyMax)), MissingBodyMax, nil},
		{"over it", strings.NewReader(strings.Repeat("a", 3*MissingBodyMax)), 3 * MissingBodyMax, nil},
		{"broken off", io.MultiReader(strings.NewReader("half"), failedReader{broken}), 4, broken},
	} {
		data, rest, whole := PeekRefusal(c.body)
		all, err := io.ReadAll(rest)
		if len(all) != c.size || !errors.Is(err, c.err) || whole != (c.name == "at the limit") || (whole && len(data) != c.size) {
			t.Errorf("%s: whole %v, %d bytes, %v", c.name, whole, len(all), err)
		}
	}
}
