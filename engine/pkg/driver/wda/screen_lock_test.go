package wda

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestPressKeyScreenLock(t *testing.T) {
	for _, key := range []string{"LOCK", "lock", "UNLOCK", "unlock"} {
		t.Run(key, func(t *testing.T) {
			locked := strings.EqualFold(key, "lock")
			calls := []string{}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls = append(calls, r.Method+" "+r.URL.Path)
				if r.Method == "GET" {
					jsonResponse(w, map[string]interface{}{"value": locked})
				} else {
					jsonResponse(w, map[string]interface{}{"value": nil})
				}
			}))
			defer server.Close()
			d := createTestDriver(server)
			result := d.Execute(&flow.PressKeyStep{Key: key})
			if !result.Success {
				t.Fatalf("%s: %v", result.Message, result.Error)
			}
			want := "POST /session/test-session/wda/lock,GET /session/test-session/wda/locked"
			if !locked {
				// WDA's unlock only wakes the screen: Settings is activated
				// through XCTest, which unlocks, and home is pressed.
				want = "POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch," +
					"POST /session/test-session/wda/pressButton,GET /session/test-session/wda/locked"
			}
			if strings.Join(calls, ",") != want {
				t.Fatalf("calls=%v, want %s", calls, want)
			}
		})
	}
}

func TestPressKeyUnlockActivatesExpectedApp(t *testing.T) {
	calls := []string{}
	var launched string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if strings.HasSuffix(r.URL.Path, "/apps/launch") {
			var body map[string]interface{}
			_ = json.NewDecoder(r.Body).Decode(&body)
			launched, _ = body["bundleId"].(string)
		}
		jsonResponse(w, map[string]interface{}{"value": false})
	}))
	defer server.Close()
	d := createTestDriver(server)
	d.SetExpectedApp("com.example.app")
	if result := d.Execute(&flow.PressKeyStep{Key: "UNLOCK"}); !result.Success {
		t.Fatalf("%s: %v", result.Message, result.Error)
	}
	want := "POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch,GET /session/test-session/wda/locked"
	if strings.Join(calls, ",") != want {
		t.Fatalf("calls=%v, want %s", calls, want)
	}
	if launched != "com.example.app" {
		t.Fatalf("launched %q, want the session's app", launched)
	}
}

func TestWakeLockedScreenSettingsLaunchFails(t *testing.T) {
	calls := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if strings.HasSuffix(r.URL.Path, "/apps/launch") {
			w.WriteHeader(http.StatusInternalServerError)
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"error": "unknown error", "message": "passcode"}})
			return
		}
		jsonResponse(w, map[string]interface{}{"value": nil})
	}))
	defer server.Close()
	if err := createTestDriver(server).WakeScreen(); err == nil {
		t.Fatal("a failed Settings launch was not reported")
	}
	want := "POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch"
	if strings.Join(calls, ",") != want {
		t.Fatalf("calls=%v, want %s (no home press after a failed launch)", calls, want)
	}
}

func TestWakeScreenSkipsTV(t *testing.T) {
	// A nil client: a TV is left alone before any device access.
	if err := (&Driver{isTV: true}).WakeScreen(); err != nil {
		t.Fatal(err)
	}
}

func TestScreenLockFailures(t *testing.T) {
	for _, tc := range []struct {
		name, key           string
		postError, getError bool
		value               interface{}
	}{
		{name: "lock action fails", key: "LOCK", postError: true},
		{name: "unlock action fails", key: "UNLOCK", postError: true},
		{name: "state query fails", key: "LOCK", getError: true},
		{name: "lock did not happen", key: "LOCK", value: false},
		{name: "passcode still locked", key: "UNLOCK", value: true},
		{name: "invalid state", key: "UNLOCK", value: "false"},
		{name: "missing state", key: "UNLOCK"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gets := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					gets++
				}
				if (r.Method == "POST" && tc.postError) || (r.Method == "GET" && tc.getError) {
					w.WriteHeader(http.StatusInternalServerError)
					jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"error": "unknown error", "message": "device failure"}})
					return
				}
				jsonResponse(w, map[string]interface{}{"value": tc.value})
			}))
			defer server.Close()
			result := createTestDriver(server).Execute(&flow.PressKeyStep{Key: tc.key})
			if result.Success {
				t.Fatal("unexpected success")
			}
			if tc.postError && gets != 0 {
				t.Fatal("queried state after failed action")
			}
		})
	}
}

func TestScreenLockRejectsTV(t *testing.T) {
	for _, key := range []string{"LOCK", "UNLOCK"} {
		// A nil client ensures rejection occurs before any device access.
		d := &Driver{isTV: true}
		if d.Execute(&flow.PressKeyStep{Key: key}).Success {
			t.Fatal("TV lock accepted")
		}
	}
}

func TestWakeScreenStartsSessionFirst(t *testing.T) {
	calls := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if r.URL.Path == "/session" {
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"sessionId": "s1"}})
			return
		}
		jsonResponse(w, map[string]interface{}{"value": nil})
	}))
	defer server.Close()
	d := NewDriver(&Client{baseURL: server.URL, httpClient: http.DefaultClient}, nil, "")
	if err := d.WakeScreen(); err != nil {
		t.Fatal(err)
	}
	want := "POST /session,POST /session/s1/wda/unlock,POST /session/s1/wda/apps/launch,POST /session/s1/wda/pressButton"
	if strings.Join(calls, ",") != want {
		t.Fatalf("calls=%v, want %s", calls, want)
	}
}

func TestWakeScreenSessionFails(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"error": "session not created", "message": "no"}})
	}))
	defer server.Close()
	d := NewDriver(&Client{baseURL: server.URL, httpClient: http.DefaultClient}, nil, "")
	if err := d.WakeScreen(); err == nil || !strings.Contains(err.Error(), "failed to create WDA session") {
		t.Fatalf("err = %v", err)
	}
}
