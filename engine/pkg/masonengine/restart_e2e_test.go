package masonengine

// End to end: the built mason-engine and a phone that stops answering. The
// phone is hubd's stub adb.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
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
	return p.waitWithin(20*time.Second, what, ok)
}

// waitWithin is waitListed for at most within.
func (p *stubPhone) waitWithin(within time.Duration, what string, ok func(d map[string]any) bool) map[string]any {
	p.e.t.Helper()
	var d map[string]any
	for deadline := time.Now().Add(within); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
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
			shown, _ := json.Marshal(map[string]any{"state": d["state"], "ready": d["ready"], "fault": d["fault"], "name": d["name"], "model": d["model"], "osVersion": d["osVersion"],
				"passcode": d["passcode"], "available": d["available"], "prep": d["prep"]})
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

// has makes, or removes, one of the files the stub phone answers from.
func (p *stubPhone) has(file, content string) {
	p.e.t.Helper()
	path := filepath.Join(p.dir, file)
	var err error
	if content == "" {
		if err = os.Remove(path); os.IsNotExist(err) {
			err = nil
		}
	} else {
		err = os.WriteFile(path, []byte(content), 0o600)
	}
	if err != nil {
		p.e.t.Fatal(err)
	}
}

// restartUser is somebody who calls the engine: on its admin socket, or as a
// principal on its front socket.
type restartUser struct {
	name  string
	sub   string // "": the admin socket
	perms []string
	lease string
}

// do sends one request as u, logs it with its answer, and returns that.
func (p *stubPhone) do(u restartUser, method, path string, body any) (int, map[string]any) {
	p.e.t.Helper()
	sock, principal := p.e.adminSocket(), ""
	if u.sub != "" {
		now := time.Now().Unix()
		sock = p.e.frontSocket()
		principal = SignPrincipal(p.e.key, daemon.Principal{Sub: u.sub, Role: "developer", Perms: u.perms, Node: "scratch", IssuedAt: now, Expires: now + 120})
	}
	code, out := p.e.callLease(sock, method, path, principal, u.lease, body)
	sent := ""
	if body != nil {
		raw, _ := json.Marshal(body)
		sent = " " + string(raw)
	}
	shown := any(out)
	if d, ok := out["device"].(map[string]any); ok {
		shown = map[string]any{"device": map[string]any{"state": d["state"], "ready": d["ready"], "available": d["available"], "prep": d["prep"]}, "restart": out["restart"]}
	} else if refusal, ok := out["error"]; ok {
		shown = refusal
	}
	answer, _ := json.Marshal(shown)
	p.e.t.Logf("$ %s: %s %s%s\n%d %s", u.name, method, path, sent, code, answer)
	return code, out
}

const stubRestart = "/v1/devices/" + stubSerial + "/restart"

// waitRestart polls the phone's restart until it is ok, and logs that answer.
func (p *stubPhone) waitRestart(u restartUser, what string, within time.Duration, ok func(r map[string]any) bool) map[string]any {
	p.e.t.Helper()
	var r map[string]any
	for deadline := time.Now().Add(within); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		_, body := p.e.call(p.e.adminSocket(), "GET", stubRestart, "", nil)
		if r, _ = body["restart"].(map[string]any); r != nil && ok(r) {
			p.do(u, "GET", stubRestart, nil)
			return r
		}
	}
	p.e.t.Fatalf("%s: never so: %v", what, r)
	return nil
}

func seenOf(r map[string]any) string { return strings.Trim(fmt.Sprint(r["seen"]), "[]") }

// restartRecords are the phone's restarts in the command log, as
// result:error.
func (p *stubPhone) restartRecords() []string {
	p.e.t.Helper()
	_, _, raw := p.e.auditGet(0)
	var page struct {
		Records []map[string]any `json:"records"`
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		p.e.t.Fatal(err)
	}
	var out []string
	p.e.t.Logf("$ admin: GET /v1/audit?after=0, its restartDevice records")
	for _, r := range page.Records {
		if r["name"] != "restartDevice" {
			continue
		}
		shown, _ := json.Marshal(map[string]any{"deviceId": r["deviceId"], "principal": r["principal"], "kind": r["kind"], "name": r["name"],
			"argsRedacted": r["argsRedacted"], "result": r["result"], "error": r["error"]})
		p.e.t.Logf("%s", shown)
		text, _ := r["error"].(string)
		out = append(out, fmt.Sprint(r["result"], ":", text))
	}
	return out
}

func errorOf(body map[string]any) (code, message string, details map[string]any) {
	e, _ := body["error"].(map[string]any)
	code, _ = e["code"].(string)
	message, _ = e["message"].(string)
	details, _ = e["details"].(map[string]any)
	return code, message, details
}

func isPrep(state, step string) func(map[string]any) bool {
	return func(d map[string]any) bool {
		prep, _ := d["prep"].(map[string]any)
		got, _ := prep["step"].(string)
		return prep["state"] == state && got == step
	}
}

var (
	stubUse    = []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}
	stubManage = []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesManage}
)

// The holder of a phone's lease restarts it, and has it again with the same
// lease.
func TestE2E_PhoneRestart_ByItsHolder(t *testing.T) {
	p := newStubPhone(t)
	p.e.start("--audit-dir", filepath.Join(p.e.dir, "audit"))
	p.waitListed("ready, its passcode read", func(d map[string]any) bool { return isPrep("ready", "")(d) && d["passcode"] == "none" })
	holder := restartUser{name: "holder", sub: "key:7", perms: stubUse}
	code, body := p.do(holder, "POST", "/v1/leases", map[string]any{"device": stubSerial, "ttlSec": 1200})
	lease, _ := body["lease"].(map[string]any)
	if code != 200 {
		t.Fatalf("lease: %d %v", code, body)
	}
	holder.lease, _ = lease["id"].(string)
	attach := func(when string) {
		t.Helper()
		if code, body := p.do(holder, "POST", "/v1/devices/"+stubSerial+"/attach", map[string]any{"platform": "mock", "driver": "mock"}); code != 200 {
			t.Fatalf("attach %s: %d %v", when, code, body)
		}
	}
	attach("before it")

	code, body = p.do(holder, "POST", stubRestart, map[string]any{})
	d, _ := body["device"].(map[string]any)
	if effect, _ := body["restart"].(map[string]any); code != 200 || effect["reattach"] != true || d["state"] != "restarting" || !isPrep("preparing", "restart")(d) {
		t.Fatalf("restart: %d %v", code, body)
	}
	p.waitRestart(holder, "gone", 30*time.Second, func(r map[string]any) bool { return seenOf(r) == "sent left" && r["running"] == true })
	p.waitListed("while it is gone", func(d map[string]any) bool { return d["state"] == "restarting" && isPrep("preparing", "restart")(d) })
	code, body = p.do(holder, "POST", "/v1/devices/"+stubSerial+"/commands/back", map[string]any{})
	if c, _, details := errorOf(body); code != 409 || c != "DEVICE_IN_USE" || details["heldBy"] != "restart" || details["since"] == nil {
		t.Errorf("a command during it: %d %v", code, body)
	}
	// It is listed again and answers, and its boot has not completed.
	p.has("state", "")
	time.Sleep(7 * time.Second)
	if r := p.waitRestart(holder, "booting", time.Second, func(map[string]any) bool { return true }); seenOf(r) != "sent left" {
		t.Errorf("before its boot has completed: %v", r)
	}
	p.has("booting", "")
	r := p.waitRestart(holder, "over", 30*time.Second, func(r map[string]any) bool { return r["running"] == false })
	if r["outcome"] != "ok" || seenOf(r) != "sent left returned prepared" {
		t.Errorf("its end: %v", r)
	}
	p.waitListed("after it", func(d map[string]any) bool { return d["ready"] == true && isPrep("ready", "")(d) })
	code, body = p.do(holder, "GET", "/v1/leases/"+holder.lease, nil)
	if after, _ := body["lease"].(map[string]any); code != 200 || after["id"] != lease["id"] || after["expiresAt"] != lease["expiresAt"] {
		t.Errorf("the lease: %d %v, was %v", code, body, lease)
	}
	attach("after it")
	if code, body := p.do(holder, "POST", "/v1/devices/"+stubSerial+"/commands/back", map[string]any{}); code != 200 {
		t.Errorf("a command after it: %d %v", code, body)
	}
	if got := p.restartRecords(); strings.Join(got, "|") != "ok:" {
		t.Errorf("records %q", got)
	}
}

// Every refusal the stub phone can meet, each with its record, and a phone
// with a PIN that waits for its first unlock.
func TestE2E_PhoneRestart_RefusalsAndFirstUnlock(t *testing.T) {
	p := newStubPhone(t)
	p.has("credential", "PIN")
	for i, kv := range p.e.env {
		if strings.HasPrefix(kv, EnvDiscovery+"=only:") {
			p.e.env[i] = kv + ",mock-1"
		}
	}
	p.e.env = append(p.e.env, "MAESTRO_D_MOCK_DEVICES=mock-1")
	if err := os.WriteFile(filepath.Join(p.e.home(), "config.json"), []byte(`{"hubDevices":[{"id":"`+stubSerial+`"},{"id":"mock-1"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	p.e.start("--audit-dir", filepath.Join(p.e.dir, "audit"))
	p.waitListed("ready, its passcode read", func(d map[string]any) bool { return isPrep("ready", "")(d) && d["passcode"] == "set" })
	admin := restartUser{name: "admin"}
	holder := restartUser{name: "holder", sub: "key:7", perms: stubUse}
	other := restartUser{name: "another key", sub: "key:8", perms: stubUse}
	manager := restartUser{name: "manager", sub: "key:9", perms: stubManage}
	var refused []string
	refusal := func(u restartUser, path string, body any, status int, code, holds string) map[string]any {
		t.Helper()
		got, answer := p.do(u, "POST", path, body)
		c, message, details := errorOf(answer)
		held, _ := details["heldBy"].(string)
		if got != status || c != code || held != holds {
			t.Errorf("%s: %d %v, want %d %s held by %q", u.name, got, answer, status, code, holds)
		}
		refused = append(refused, "refused:"+message)
		return details
	}
	allow := map[string]any{"allowPasscode": true}
	refusal(admin, "/v1/devices/NOT-THERE/restart", allow, 404, "DEVICE_NOT_FOUND", "")
	refusal(admin, "/v1/devices/mock-1/restart", allow, 501, "CAPABILITY_UNAVAILABLE", "")
	refusal(other, stubRestart, allow, 403, "FORBIDDEN", "")
	for _, body := range []any{nil, map[string]any{"allowPasscode": false}} {
		if details := refusal(manager, stubRestart, body, 400, "USAGE", ""); details["passcode"] != "set" {
			t.Errorf("details %v", details)
		}
	}
	code, body := p.do(holder, "POST", "/v1/leases", map[string]any{"device": stubSerial, "ttlSec": 120})
	lease, _ := body["lease"].(map[string]any)
	if code != 200 {
		t.Fatalf("lease: %d %v", code, body)
	}
	holder.lease, _ = lease["id"].(string)
	refusal(other, stubRestart, allow, 403, "FORBIDDEN", "")
	if details := refusal(manager, stubRestart, allow, 409, "DEVICE_IN_USE", "lease"); details["holder"] != "key:7" {
		t.Errorf("details %v", details)
	}
	now := time.Now().UTC()
	starts := now.Add(5 * time.Minute).Format(time.RFC3339)
	code, body = p.do(holder, "POST", "/v1/reservations", map[string]any{"device": stubSerial, "startAt": starts, "ttlSec": 60, "clientTime": now.Format(time.RFC3339)})
	reserved, _ := body["lease"].(map[string]any)
	if code != 200 {
		t.Fatalf("reserve: %d %v", code, body)
	}
	if details := refusal(holder, stubRestart, allow, 409, "DEVICE_IN_USE", "reservation"); details["startsAt"] != reserved["startsAt"] {
		t.Errorf("details %v, want the start %v", details, reserved["startsAt"])
	}
	for _, l := range []map[string]any{reserved, lease} {
		id, _ := l["id"].(string)
		if code, body := p.do(holder, "DELETE", "/v1/leases/"+id, nil); code != 200 {
			t.Fatalf("release: %d %v", code, body)
		}
	}
	if reboots, err := os.ReadFile(filepath.Join(p.dir, "reboots")); err == nil {
		t.Fatalf("a refused restart reached the phone: %s", reboots)
	}

	// Its PIN must be entered after this one.
	p.waitListed("free again", func(d map[string]any) bool { return d["available"] == true })
	if code, body := p.do(manager, "POST", stubRestart, allow); code != 200 || body["restart"] != nil {
		t.Fatalf("restart: %d %v", code, body)
	}
	refusal(manager, stubRestart, allow, 409, "DEVICE_IN_USE", "restart")
	p.waitRestart(manager, "gone", 30*time.Second, func(r map[string]any) bool { return seenOf(r) == "sent left" })
	p.has("state", "")
	p.has("booting", "")
	r := p.waitRestart(manager, "over", 90*time.Second, func(r map[string]any) bool { return r["running"] == false })
	needs, _ := r["needsHand"].(map[string]any)
	if r["outcome"] != "unsure" || seenOf(r) != "sent left returned" || needs["reason"] != "passcode" || needs["message"] != "enter the passcode on the phone" {
		t.Errorf("its end: %v", r)
	}
	locked := func(d map[string]any) bool {
		prep, _ := d["prep"].(map[string]any)
		needs, _ := prep["needsHand"].(map[string]any)
		return isPrep("failed", "unlock")(d) && needs["reason"] == "passcode"
	}
	notLeased := func(when string) {
		t.Helper()
		p.waitListed(when, locked)
		holder.lease = ""
		code, body := p.do(holder, "POST", "/v1/leases", map[string]any{"device": stubSerial, "ttlSec": 60})
		if c, _, _ := errorOf(body); code != 409 || c != "DEVICE_IN_USE" {
			t.Errorf("a lease %s: %d %v", when, code, body)
		}
	}
	notLeased("while it is locked")
	if code, body := p.do(manager, "POST", "/v1/devices/"+stubSerial+"/prepare", nil); code != 200 {
		t.Errorf("retry: %d %v", code, body)
	}
	notLeased("after Retry")
	t.Log("the PIN is entered on the phone")
	p.has("locked", "")
	deadline := time.Now().Add(45 * time.Second) // it is asked every 30 s
	for time.Now().Before(deadline) {
		if _, body := p.e.call(p.e.adminSocket(), "GET", "/v1/devices", "", nil); !strings.Contains(fmt.Sprint(body), "needsHand") {
			break
		}
		time.Sleep(time.Second)
	}
	p.waitListed("once it is unlocked", func(d map[string]any) bool { return isPrep("ready", "")(d) && !locked(d) && d["available"] == true })
	if code, body := p.do(holder, "POST", "/v1/leases", map[string]any{"device": stubSerial, "ttlSec": 60}); code != 200 {
		t.Errorf("a lease once it is unlocked: %d %v", code, body)
	}
	want := append(refused, "unsure:waits for its first unlock")
	if got := p.restartRecords(); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("records:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// hangs starts an engine whose recovery is quick, and has the phone's shell
// hang once it is ready and its passcode is read.
func (p *stubPhone) hangs() {
	p.e.t.Helper()
	p.e.env = append(p.e.env, "MAESTRO_D_TEST_RECOVERY_SCALE=300")
	p.e.start("--audit-dir", filepath.Join(p.e.dir, "audit"))
	p.waitListed("ready, its passcode read", func(d map[string]any) bool { return isPrep("ready", "")(d) && d["passcode"] == "none" })
	p.has("hangs", "yes")
	p.e.t.Logf("its adb shell hangs")
}

// times is how many lines the stub wrote to file.
func (p *stubPhone) times(file string) int {
	data, err := os.ReadFile(filepath.Join(p.dir, file))
	if err != nil && !os.IsNotExist(err) {
		p.e.t.Fatal(err)
	}
	return strings.Count(string(data), "\n")
}

// needsUnreachable is a listed phone that needs a hand with message.
func needsUnreachable(message string) func(map[string]any) bool {
	return func(d map[string]any) bool {
		prep, _ := d["prep"].(map[string]any)
		needs, _ := prep["needsHand"].(map[string]any)
		return needs["reason"] == "unreachable" && needs["message"] == message
	}
}

// A phone whose shell hangs is found out, reconnected and restarted once.
func TestE2E_PhoneRestart_ByMason(t *testing.T) {
	p := newStubPhone(t)
	p.hangs()
	p.waitWithin(90*time.Second, "restarted by Mason", func(d map[string]any) bool { return d["state"] == "restarting" })
	p.waitRestart(restartUser{name: "admin"}, "gone", 30*time.Second, func(r map[string]any) bool { return seenOf(r) == "sent left" })
	if p.times("reconnects") != 1 || p.times("reboots") != 1 {
		t.Fatalf("%d reconnects and %d reboots, want one each", p.times("reconnects"), p.times("reboots"))
	}
	t.Logf("$ cat reconnects reboots\nreconnect\nreboot")
	p.has("state", "")
	p.has("booting", "")
	r := p.waitRestart(restartUser{name: "admin"}, "over", 60*time.Second, func(r map[string]any) bool { return r["running"] == false })
	if r["outcome"] != "ok" || r["by"] != "mason" || seenOf(r) != "sent left returned prepared" {
		t.Errorf("its end: %v", r)
	}
	p.waitListed("after it", func(d map[string]any) bool {
		prep, _ := d["prep"].(map[string]any)
		return d["available"] == true && isPrep("ready", "")(d) && prep["needsHand"] == nil
	})
	if got := p.restartRecords(); strings.Join(got, "|") != "ok:" || p.times("reboots") != 1 {
		t.Errorf("records %q, %d reboots", got, p.times("reboots"))
	}
}

func TestE2E_PhoneRestart_NoCommandReachesIt(t *testing.T) {
	p := newStubPhone(t)
	p.has("refuses", "yes")
	p.hangs()
	p.waitWithin(90*time.Second, "needs a hand", needsUnreachable("no restart command reaches it; force-restart it by hand"))
	r := p.waitRestart(restartUser{name: "admin"}, "over", 10*time.Second, func(r map[string]any) bool { return r["running"] == false })
	if r["outcome"] != "failed" || r["by"] != "mason" || p.times("reconnects") != 1 || p.times("reboots") != 0 {
		t.Errorf("its end: %v, %d reconnects, %d reboots", r, p.times("reconnects"), p.times("reboots"))
	}
}

func TestE2E_PhoneRestart_AutoRestartOff(t *testing.T) {
	p := newStubPhone(t)
	if err := os.WriteFile(filepath.Join(p.e.home(), "config.json"), []byte(`{"hubDevices":[{"id":"`+stubSerial+`","autoRestart":false}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	p.hangs()
	off := needsUnreachable("it does not answer, and Mason does not restart it by itself (automatic restarts are off for it)")
	p.waitWithin(90*time.Second, "needs a hand", off)
	time.Sleep(5 * time.Second)
	p.waitListed("later", off)
	if got := p.restartRecords(); len(got) != 0 || p.times("reconnects") != 1 || p.times("reboots") != 0 {
		t.Errorf("records %q, %d reconnects, %d reboots", got, p.times("reconnects"), p.times("reboots"))
	}
}
