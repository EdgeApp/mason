package masonengine

// End to end: the built mason-engine and a phone that stops answering. The
// phone is hubd's stub adb.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// stubPhone is the one Android phone of an engine whose adb is the stub.
type stubPhone struct {
	e   *serveE2E
	dir string // what the stub answers from
}

const stubSerial = "STUB-1"

// newStubPhone gives an engine, not started yet, a phone that works.
func newStubPhone(t *testing.T) *stubPhone {
	t.Helper()
	e := newServeE2E(t)
	e.configured = true
	data, err := filepath.Abs(filepath.Join("..", "hubd", "testdata", "wifi-address"))
	if err != nil {
		t.Fatal(err)
	}
	p := &stubPhone{e: e, dir: filepath.Join(e.dir, "phone")}
	for _, dir := range []string{p.dir, e.home()} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(e.home(), "config.json"), []byte(`{"hubDevices":[{"id":"`+stubSerial+`"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	e.env = append(e.env, "PATH="+filepath.Join(data, "bin")+string(os.PathListSeparator)+os.Getenv("PATH"),
		"ANDROID_HOME=", "ANDROID_SDK_ROOT=", "STUB_PHONE="+p.dir, "STUB_SERIAL="+stubSerial,
		"MAESTRO_D_BROWSER_START_PROBE=off", EnvDiscovery+"=only:"+stubSerial, "MAESTRO_D_MOCK_DEVICES=")
	return p
}

// turns has adb list the phone in state, "device" for one that works.
func (p *stubPhone) turns(state string) {
	p.e.t.Helper()
	path := filepath.Join(p.dir, "state")
	err := os.Remove(path)
	if state != "device" {
		err = os.WriteFile(path, []byte(state), 0o600)
	}
	if err != nil {
		p.e.t.Fatal(err)
	}
}

// waitListed lists the devices until the phone's entry is ok, and logs it.
func (p *stubPhone) waitListed(what string, ok func(d map[string]any) bool) map[string]any {
	p.e.t.Helper()
	var d map[string]any
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		code, body := p.e.call(p.e.adminSocket(), "GET", "/v1/devices", "", nil)
		if code != 200 {
			p.e.t.Fatalf("devices: %d %v", code, body)
		}
		devices, _ := body["devices"].([]any)
		for _, entry := range devices {
			if m, _ := entry.(map[string]any); strings.HasPrefix(m["id"].(string), stubSerial) {
				d = m
			}
		}
		if d != nil && ok(d) {
			shown, _ := json.Marshal(map[string]any{"state": d["state"], "ready": d["ready"], "fault": d["fault"], "name": d["name"], "model": d["model"], "osVersion": d["osVersion"]})
			p.e.t.Logf("%s: %s", what, shown)
			return d
		}
	}
	p.e.t.Fatalf("%s: never so listed: %v", what, d)
	return nil
}

func TestE2E_PhoneRestart_OfflinePhoneKeepsItsName(t *testing.T) {
	p := newStubPhone(t)
	engine := p.e.start()
	worked := p.waitListed("working", func(d map[string]any) bool { return d["ready"] == true && d["model"] != nil })
	if worked["fault"] != nil || worked["name"] == nil || worked["osVersion"] == nil {
		t.Fatalf("working: %v", worked)
	}
	known := func(when string, d map[string]any) {
		t.Helper()
		for _, field := range []string{"name", "model", "osVersion"} {
			if d[field] != worked[field] {
				t.Errorf("%s: %s %v, want %v", when, field, d[field], worked[field])
			}
		}
		if d["ready"] != false || d["available"] != nil {
			t.Errorf("%s: %v, want it not ready", when, d)
		}
	}
	is := func(state, fault string) func(map[string]any) bool {
		return func(d map[string]any) bool { return d["state"] == state && d["fault"] == fault }
	}
	p.turns("offline")
	known("offline", p.waitListed("offline", is("offline", "unreachable")))

	_ = engine.cmd.Process.Signal(syscall.SIGTERM)
	if code := engine.waitExit(t, 15*time.Second); code != 0 {
		t.Fatalf("the engine ended with %d", code)
	}
	p.e.start()
	known("after an engine restart", p.waitListed("offline, after an engine restart", is("offline", "unreachable")))
	p.turns("unauthorized")
	known("unauthorized", p.waitListed("unauthorized", is("unauthorized", "untrusted")))
	p.turns("device")
	p.waitListed("working again", func(d map[string]any) bool { return d["ready"] == true && d["fault"] == nil })
}
