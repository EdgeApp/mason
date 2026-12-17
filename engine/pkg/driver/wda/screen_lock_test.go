package wda

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func TestPressKeyScreenLock(t *testing.T) {
	for _, key := range []string{"LOCK", "lock", "UNLOCK", "unlock"} {
		t.Run(key, func(t *testing.T) {
			locked := strings.EqualFold(key, "lock")
			calls := []string{}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls = append(calls, r.Method+" "+r.URL.Path)
				if r.URL.Path == "/wda/activeAppInfo" {
					// A locked phone has SpringBoard in front.
					jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"bundleId": springboardBundleID}})
				} else if r.Method == "GET" {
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
				want = "GET /wda/activeAppInfo,GET /session/test-session/wda/apps/list,POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch," +
					"POST /session/test-session/wda/pressButton,GET /session/test-session/wda/locked"
			}
			if strings.Join(calls, ",") != want {
				t.Fatalf("calls=%v, want %s", calls, want)
			}
		})
	}
}

// unlockServer is a WDA whose /wda/activeAppInfo names front and whose
// lock state reads unlocked; it records each call and the app launched.
func unlockServer(front string) (*httptest.Server, *[]string, *string) {
	calls := []string{}
	var launched string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		switch {
		case r.URL.Path == "/wda/activeAppInfo":
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"bundleId": front}})
			return
		case strings.HasSuffix(r.URL.Path, "/apps/launch"):
			var body map[string]interface{}
			_ = json.NewDecoder(r.Body).Decode(&body)
			launched, _ = body["bundleId"].(string)
		}
		jsonResponse(w, map[string]interface{}{"value": false})
	}))
	return server, &calls, &launched
}

func TestPressKeyUnlockActivatesExpectedApp(t *testing.T) {
	server, calls, launched := unlockServer(springboardBundleID)
	defer server.Close()
	d := createTestDriver(server)
	d.SetExpectedApp("com.example.app")
	if result := d.Execute(&flow.PressKeyStep{Key: "UNLOCK"}); !result.Success {
		t.Fatalf("%s: %v", result.Message, result.Error)
	}
	want := "GET /wda/activeAppInfo,GET /session/test-session/wda/apps/list,POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch,GET /session/test-session/wda/locked"
	if strings.Join(*calls, ",") != want {
		t.Fatalf("calls=%v, want %s", *calls, want)
	}
	if *launched != "com.example.app" {
		t.Fatalf("launched %q, want the session's app", *launched)
	}
}

// A session that named no app (an attach without appId that opened its app
// with openLink) brings back the last app a read showed, not Settings and
// the home screen.
func TestPressKeyUnlockActivatesSeenApp(t *testing.T) {
	server, calls, launched := unlockServer(springboardBundleID)
	defer server.Close()
	d := createTestDriver(server)
	d.noteSeenApp("com.example.seen")
	if result := d.Execute(&flow.PressKeyStep{Key: "UNLOCK"}); !result.Success {
		t.Fatalf("%s: %v", result.Message, result.Error)
	}
	want := "GET /wda/activeAppInfo,GET /session/test-session/wda/apps/list,POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch,GET /session/test-session/wda/locked"
	if strings.Join(*calls, ",") != want {
		t.Fatalf("calls=%v, want %s (no home press)", *calls, want)
	}
	if *launched != "com.example.seen" {
		t.Fatalf("launched %q, want the app last seen", *launched)
	}
}

// An app other than SpringBoard in front means the phone is not locked:
// UNLOCK leaves it there and only checks the lock state.
func TestPressKeyUnlockLeavesAnUnlockedPhone(t *testing.T) {
	server, calls, launched := unlockServer("com.example.other")
	defer server.Close()
	d := createTestDriver(server)
	if result := d.Execute(&flow.PressKeyStep{Key: "UNLOCK"}); !result.Success {
		t.Fatalf("%s: %v", result.Message, result.Error)
	}
	want := "GET /wda/activeAppInfo,GET /session/test-session/wda/locked"
	if strings.Join(*calls, ",") != want || *launched != "" {
		t.Fatalf("calls=%v launched %q, want %s", *calls, *launched, want)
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
	if err := createTestDriver(server).WakeScreen(context.Background()); err == nil {
		t.Fatal("a failed Settings launch was not reported")
	}
	want := "POST /session/test-session/wda/unlock,POST /session/test-session/wda/apps/launch"
	if strings.Join(calls, ",") != want {
		t.Fatalf("calls=%v, want %s (no home press after a failed launch)", calls, want)
	}
}

func TestWakeScreenSkipsTV(t *testing.T) {
	// A nil client: a TV is left alone before any device access.
	if err := (&Driver{isTV: true}).WakeScreen(context.Background()); err != nil {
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
				if r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/wda/locked") {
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
	if err := d.WakeScreen(context.Background()); err != nil {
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
	if err := d.WakeScreen(context.Background()); err == nil || !strings.Contains(err.Error(), "failed to create WDA session") {
		t.Fatalf("err = %v", err)
	}
}

// A wake whose bound has run out starts no step, and one cut while WDA
// pressed unlock launches nothing: the screen is left to whoever has the
// phone now.
func TestWakeScreenStopsAtItsBound(t *testing.T) {
	calls := []string{}
	var cancel context.CancelFunc
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		if strings.HasSuffix(r.URL.Path, "/wda/unlock") && cancel != nil {
			cancel()
		}
		jsonResponse(w, map[string]interface{}{"value": nil})
	}))
	defer server.Close()
	ended, end := context.WithCancel(context.Background())
	end()
	if err := createTestDriver(server).WakeScreen(ended); err == nil || len(calls) != 0 {
		t.Fatalf("an ended wake: %v, calls=%v", err, calls)
	}
	var ctx context.Context
	ctx, cancel = context.WithCancel(context.Background())
	defer cancel()
	if err := createTestDriver(server).WakeScreen(ctx); err == nil {
		t.Fatal("a wake cut at unlock was reported woken")
	}
	if want := "POST /session/test-session/wda/unlock"; strings.Join(calls, ",") != want {
		t.Fatalf("calls=%v, want %s", calls, want)
	}
}

// overlayServer is a WDA with SpringBoard in front, apps active (by
// /wda/apps/list) and /wda/locked answering locked; it records each call,
// with the app each launch named.
func overlayServer(t *testing.T, apps []string, locked bool) (*httptest.Server, *[]string) {
	t.Helper()
	var mu sync.Mutex
	calls := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path)
		if strings.HasSuffix(r.URL.Path, "/wda/apps/launch") {
			var body struct {
				BundleID string `json:"bundleId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			calls = append(calls, "launch "+body.BundleID)
		}
		mu.Unlock()
		switch {
		case r.URL.Path == "/session" && r.Method == "POST":
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"sessionId": "test-session"}})
		case r.URL.Path == "/wda/activeAppInfo":
			jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"bundleId": springboardBundleID}})
		case strings.HasSuffix(r.URL.Path, "/wda/apps/list"):
			list := []interface{}{}
			for i, id := range apps {
				list = append(list, map[string]interface{}{"pid": 100 + i, "bundleId": id})
			}
			jsonResponse(w, map[string]interface{}{"value": list})
		case strings.HasSuffix(r.URL.Path, "/wda/locked"):
			jsonResponse(w, map[string]interface{}{"value": locked})
		default:
			jsonResponse(w, map[string]interface{}{"value": nil})
		}
	}))
	t.Cleanup(server.Close)
	return server, &calls
}

// SpringBoard in front of an unlocked phone (a permission alert over the
// app, Notification Center, Control Center) is not a lock screen: an attach
// (no app) and UNLOCK leave the app and the alert in front. SpringBoard
// alone, or an app under it while /wda/locked says locked, is woken.
func TestSpringBoardOverAnUnlockedAppIsNotWoken(t *testing.T) {
	alert := []string{springboardBundleID, "com.example.app"}
	for _, tc := range []struct {
		name   string
		apps   []string
		locked bool
		wake   bool
	}{
		{name: "alert over an unlocked app", apps: alert},
		{name: "runner and unknown processes beside SpringBoard", apps: []string{springboardBundleID, "unknown", "com.example.mason.wda.xctrunner"}, wake: true},
		{name: "SpringBoard alone", apps: []string{springboardBundleID}, wake: true},
		{name: "an app under it while WDA says locked", apps: alert, locked: true, wake: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server, calls := overlayServer(t, tc.apps, tc.locked)
			d := NewDriver(&Client{baseURL: server.URL, httpClient: http.DefaultClient}, &core.PlatformInfo{Platform: "ios"}, "")
			if err := d.EnsureSession(""); err != nil {
				t.Fatal(err)
			}
			if woke := len(wakeCalls(*calls)) > 0; woke != tc.wake {
				t.Fatalf("attach woke %t, want %t: %v", woke, tc.wake, *calls)
			}
		})
	}
	server, calls := overlayServer(t, alert, false)
	d := createTestDriver(server)
	d.SetExpectedApp("com.example.app")
	if result := d.Execute(&flow.PressKeyStep{Key: "UNLOCK"}); !result.Success {
		t.Fatalf("%s: %v", result.Message, result.Error)
	}
	want := "GET /wda/activeAppInfo,GET /session/test-session/wda/apps/list,GET /session/test-session/wda/locked,GET /session/test-session/wda/locked"
	if strings.Join(*calls, ",") != want {
		t.Fatalf("UNLOCK over an alert: calls=%v, want %s", *calls, want)
	}
}
