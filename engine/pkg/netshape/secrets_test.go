package netshape

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// secretShaper is a node with a TLS shaper whose calls name ROUTER_TOKEN
// in a header, the query and the body, and the secrets file that holds it.
func secretShaper(t *testing.T, secrets string, mode os.FileMode) (*Shaper, *recorder, *[]string, string) {
	t.Helper()
	rec := &recorder{}
	srv := httptest.NewTLSServer(rec)
	t.Cleanup(srv.Close)
	dir := t.TempDir()
	secretsPath := filepath.Join(dir, "shaping.json")
	if secrets != "" {
		if err := os.WriteFile(secretsPath, []byte(secrets), mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(secretsPath, mode); err != nil {
			t.Fatal(err)
		}
	}
	path := writeConfig(t, dir, `{
		"hubDevices": [{"id": "phone", "trafficShaping": {
			"setTrafficShape": {"method": "POST", "url": "`+srv.URL+`/set/{{secret:ROUTER_PATH}}?token={{secret:ROUTER_TOKEN}}&mbit=${mbit}",
				"headers": {"Authorization": "Bearer {{secret:ROUTER_TOKEN}}"},
				"body": {"token": "{{secret:ROUTER_TOKEN}}", "note": "for ${deviceId} {{secret:ROUTER_TOKEN}}", "mbit": "${mbit}"},
				"insecureSkipVerify": true},
			"resetTrafficShape": {"method": "DELETE", "url": "`+srv.URL+`/reset", "insecureSkipVerify": true}
		}}],
		"secretsFile": "shaping.json"
	}`, 0o600)
	var lines []string
	s := &Shaper{ConfigPath: path, DeviceID: "phone", Log: func(format string, a ...any) {
		lines = append(lines, strings.TrimSpace(fmt.Sprintf(format, a...)))
	}}
	return s, rec, &lines, secretsPath
}

func TestShaper_SecretsAreFilledAndNeverShown(t *testing.T) {
	s, rec, lines, _ := secretShaper(t, `{"ROUTER_TOKEN": "tok en/1", "ROUTER_PATH": "p ath", "UNUSED": "x"}`, 0o600)
	if _, err := s.Set(context.Background(), Values{Mbit: 2}); err != nil {
		t.Fatal(err)
	}
	got := rec.last(t)
	if got.Auth != "Bearer tok en/1" || got.Path != "/set/p ath" || got.Query != "token=tok+en%2F1&mbit=2" {
		t.Fatalf("request = %+v", got)
	}
	if want := `{"mbit":2,"note":"for phone tok en/1","token":"tok en/1"}`; got.Body != want {
		t.Fatalf("body = %s, want %s", got.Body, want)
	}
	if len(*lines) != 1 || strings.Contains((*lines)[0], "tok") || strings.Contains((*lines)[0], "p ath") ||
		!strings.Contains((*lines)[0], "/set/[secret]?[redacted]") || !strings.Contains((*lines)[0], "Authorization=[redacted]") {
		t.Fatalf("log = %q", *lines)
	}
	// A call that names no secret needs no secrets file.
	if _, err := s.Reset(context.Background()); err != nil {
		t.Fatal(err)
	}
	// An answer that fails names the call without its secrets.
	rec.mu.Lock()
	rec.status = 500
	rec.mu.Unlock()
	_, err := s.Set(context.Background(), Values{})
	var fe *FetchError
	if !errors.As(err, &fe) || strings.Contains(err.Error(), "tok") || strings.Contains(err.Error(), "p ath") || !strings.Contains(err.Error(), "/set/[secret]") {
		t.Fatalf("err = %v", err)
	}
}

func TestShaper_MissingSecret(t *testing.T) {
	s, rec, _, _ := secretShaper(t, `{"ROUTER_TOKEN": "t"}`, 0o600)
	_, err := s.Set(context.Background(), Values{})
	var se *SecretError
	if !errors.As(err, &se) || err.Error() != "secret ROUTER_PATH is not set on this node" {
		t.Fatalf("err = %v", err)
	}
	if len(rec.reqs) != 0 {
		t.Fatal("a call with a missing secret was sent")
	}
	// No secrets file at all: the first name the call uses is missing.
	s, _, _, _ = secretShaper(t, "", 0o600)
	if _, err := s.Set(context.Background(), Values{}); err == nil || !strings.HasPrefix(err.Error(), "secret ROUTER_") {
		t.Fatalf("no file: %v", err)
	}
}

func TestShaper_SecretsFileRefused(t *testing.T) {
	// Readable by others: refused at load, so the call is not sent.
	s, rec, _, _ := secretShaper(t, `{"ROUTER_TOKEN": "t", "ROUTER_PATH": "p"}`, 0o640)
	if _, err := s.Set(context.Background(), Values{}); err == nil || !strings.Contains(err.Error(), "readable by others") || strings.Contains(err.Error(), `"t"`) {
		t.Fatalf("open file: %v", err)
	}
	if len(rec.reqs) != 0 {
		t.Fatal("a call with an open secrets file was sent")
	}
	// Opened up after the config loaded (a hub's snapshot): refused at send.
	s, rec, _, secretsPath := secretShaper(t, `{"ROUTER_TOKEN": "t", "ROUTER_PATH": "p"}`, 0o600)
	cfg, err := LoadConfig(s.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	s.Config = func() *Config { return cfg }
	if err := os.Chmod(secretsPath, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Set(context.Background(), Values{}); err == nil || !strings.Contains(err.Error(), "readable by others") {
		t.Fatalf("opened later: %v", err)
	}
	// Not a JSON object of strings.
	if err := os.Chmod(secretsPath, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`["t"]`, `{"ROUTER_TOKEN": 1}`, `null`, `{`} {
		if err := os.WriteFile(secretsPath, []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Set(context.Background(), Values{}); err == nil || !strings.Contains(err.Error(), "is not a JSON object of names to strings") {
			t.Fatalf("%s: %v", bad, err)
		}
	}
	if len(rec.reqs) != 0 {
		t.Fatal("a refused call was sent")
	}
	// A directory where the file should be.
	if err := os.Remove(secretsPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(secretsPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadSecrets(secretsPath); err == nil || !strings.HasPrefix(err.Error(), "secretsFile:") {
		t.Fatalf("directory: %v", err)
	}
	if got, err := ReadSecrets(""); err != nil || len(got) != 0 {
		t.Fatalf("no file named: %v %v", got, err)
	}
}

// {{secret:…}} is checked at load: never in the URL's host, a name of
// A-Z, 0-9 and _, and closed.
func TestParse_SecretPlaceholders(t *testing.T) {
	call := func(url, header, body string) string {
		return `{"hubDevices": [{"id": "d", "trafficShaping": {
			"setTrafficShape": {"method": "POST", "url": "` + url + `", "headers": {"X": "` + header + `"}, "body": {"v": "` + body + `"}},
			"resetTrafficShape": {"method": "DELETE", "url": "https://h/r"}}}]}`
	}
	if _, err := ParseConfig([]byte(call("https://h/{{secret:A_1}}?q={{secret:B}}", "{{secret:C}}", "{{secret:D}}"))); err != nil {
		t.Fatal(err)
	}
	for body, want := range map[string]string{
		call("https://{{secret:HOST}}/x", "", ""):                          "not the host",
		call("https://user:{{secret:PW}}@h/x", "", ""):                     "not the host",
		call("https://h/{{secret:lower}}", "", ""):                         `secret name "lower"`,
		call("https://h/x", "{{secret:1A}}", ""):                           `header X: secret name "1A"`,
		call("https://h/x", "", "{{secret:}}"):                             `body: secret name ""`,
		call("https://h/x", "{{secret:OPEN", ""):                           "has no closing }}",
		call("https://h/x?{{secret:"+strings.Repeat("A", 65)+"}}", "", ""): "is not A-Z",
	} {
		if _, err := ParseConfig([]byte(body)); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: err = %v, want %q", body, err, want)
		}
	}
}

// Fill without secrets refuses a call that names one; FillSecrets fills a
// body string that is only a secret as a string.
func TestFillSecrets(t *testing.T) {
	c := &Call{Method: "POST", URL: "https://h/x", Body: map[string]any{"k": "{{secret:K}}", "list": []any{"{{secret:K}}", 1.0}}}
	if _, err := Fill(c, Values{}, "d"); err == nil || err.Error() != "secret K is not set on this node" {
		t.Fatalf("Fill: %v", err)
	}
	req, err := FillSecrets(c, Values{}, "d", map[string]string{"K": "${mbit}"})
	if err != nil || string(req.Body) != `{"k":"${mbit}","list":["${mbit}",1]}` || req.ShownURL != "https://h/x" {
		t.Fatalf("FillSecrets: %+v %s %v", req, req.Body, err)
	}
}
