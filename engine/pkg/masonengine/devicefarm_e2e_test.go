package masonengine

// End to end: the built mason-engine serves Device Farm from credentials
// pushed on its admin socket, against the dftest fake.

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/devicefarm/dftest"
)

// rawUnix sends one request over sock and returns the status and body.
func rawUnix(t *testing.T, sock, method, path string, header map[string]string) (int, []byte) {
	t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	req, _ := http.NewRequest(method, "http://engine"+path, nil)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := c.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, body
}

// streamEvents reads path's event stream on sock until stop holds or the
// wait ends, and returns the raw lines.
func streamEvents(t *testing.T, sock, path string, within time.Duration, stop func(line string) bool) []string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://engine"+path, nil)
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var lines []string
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		lines = append(lines, sc.Text())
		if stop(sc.Text()) {
			break
		}
	}
	return lines
}

func TestE2E_MasonEngineDeviceFarm(t *testing.T) {
	e := newServeE2E(t)
	fake := dftest.New(t)
	fake.RequireAccessKey(dfKey)
	e.env = append(e.env, "MAESTRO_D_DEVICEFARM_ENDPOINT="+fake.URL(), "MAESTRO_D_TEST_FAST_CLOUD=1",
		// The engine never reads these: Device Farm takes only the push.
		"AWS_ACCESS_KEY_ID=AKIDAMBIENTNEVERUSED0", "AWS_SECRET_ACCESS_KEY=ambient")
	e.start()
	now := time.Now().Unix()
	sign := func(perms ...string) string {
		return SignPrincipal(e.key, daemon.Principal{Sub: "key:7", Role: "developer", Perms: perms, Node: "scratch", IssuedAt: now, Expires: now + 120})
	}
	withCloud, without := sign(cloudPerms...), sign(leasePerms...)
	cloudLease := map[string]any{"select": map[string]any{"location": "cloud", "platform": "android"}, "holder": "e2e", "ttlSec": 300,
		"attach": map[string]any{}}

	// Before the push: no hub has Device Farm.
	if code, body := e.call(e.adminSocket(), "GET", "/v1/catalog?location=cloud", "", nil); code != 400 ||
		!strings.Contains(body["error"].(map[string]any)["message"].(string), "no hub in this mesh has Device Farm credentials") {
		t.Fatalf("catalog before the push: %d %v", code, body)
	}
	// The push, on the admin socket; refused on the front socket.
	pushBody := push(func(b map[string]any) { b["maxDevices"] = 1; b["sessionMinutes"] = 5 })
	if code, body := e.call(e.frontSocket(), "PUT", "/v1/cloud/devicefarm", withCloud, pushBody); code != 403 {
		t.Fatalf("front push: %d %v", code, body)
	}
	if code, body := e.call(e.adminSocket(), "PUT", "/v1/cloud/devicefarm", "", pushBody); code != 200 || body["accessKeyId"] != "…T001" {
		t.Fatalf("push: %d %v", code, body)
	}
	// testDevices.cloud first: the fake sees nothing.
	if code, body := e.call(e.frontSocket(), "POST", "/v1/leases", without, cloudLease); code != 403 {
		t.Fatalf("lease without testDevices.cloud: %d %v", code, body)
	}
	if n := len(fake.Requests()); n != 0 {
		t.Fatalf("the fake saw %d request(s) before a permitted one", n)
	}
	code, body := e.call(e.frontSocket(), "POST", "/v1/leases", withCloud, cloudLease)
	lease, _ := body["lease"].(map[string]any)
	if code != 200 || lease == nil {
		t.Fatalf("cloud lease: %d %v", code, body)
	}
	lid, dev := lease["id"].(string), lease["device"].(string)
	if !strings.HasPrefix(dev, "df-") || !strings.HasSuffix(dev, "@scratch") {
		t.Fatalf("device %q", dev)
	}
	if keys := fake.AccessKeys(); len(keys) != 1 || keys[0] != dfKey {
		t.Fatalf("the fake was called with %v", keys)
	}
	// A second lease is over the cap.
	if code, body := e.call(e.frontSocket(), "POST", "/v1/leases", withCloud, cloudLease); code != 409 ||
		!strings.Contains(body["error"].(map[string]any)["message"].(string), "cloud.deviceFarm.limits.df.maxDevices 1") {
		t.Fatalf("over the cap: %d %v", code, body)
	}
	// A screenshot through the fake's Appium.
	status, png := rawUnix(t, e.frontSocket(), "GET", "/v1/devices/"+dev+"/screenshot", map[string]string{daemon.HeaderPrincipal: withCloud, daemon.HeaderLease: lid})
	if status != 200 || !strings.HasPrefix(string(png), "\x89PNG") {
		t.Fatalf("screenshot: %d %.80q", status, png)
	}
	// The budget closes: no new launch, the phone stays held.
	if code, _ := e.call(e.adminSocket(), "PUT", "/v1/cloud/devicefarm/budget", "", map[string]any{"open": false, "reason": "The monthly cloud budget of $200 is spent"}); code != 200 {
		t.Fatal("budget")
	}
	created := len(fake.CreatedSessions())
	if code, body := e.call(e.frontSocket(), "DELETE", "/v1/leases/"+lid, withCloud, nil); code != 200 {
		t.Fatalf("release: %d %v", code, body)
	}
	if code, body := e.call(e.frontSocket(), "POST", "/v1/leases", withCloud, cloudLease); code != 409 ||
		body["error"].(map[string]any)["message"] != "The monthly cloud budget of $200 is spent" {
		t.Fatalf("a closed budget: %d %v", code, body)
	}
	if len(fake.CreatedSessions()) != created {
		t.Fatal("a closed budget created a session")
	}
	// The ledger's request: the local, resumable stream, with ids and the
	// released session's minutes.
	var released map[string]any
	lines := streamEvents(t, e.adminSocket(), "/v1/events?scope=local&after=0", 10*time.Second, func(line string) bool {
		data, ok := strings.CutPrefix(line, "data: ")
		if !ok {
			return false
		}
		var ev map[string]any
		if json.Unmarshal([]byte(data), &ev) == nil && ev["type"] == "device.released" {
			released = ev
			return true
		}
		return false
	})
	if released == nil {
		t.Fatalf("no device.released in %q", lines)
	}
	cloud, _ := released["cloud"].(map[string]any)
	minutes, _ := released["deviceMinutes"].(map[string]any)
	if cloud == nil || cloud["provider"] != "devicefarm" || !strings.Contains(cloud["ref"].(string), "session") || cloud["holder"] != "key:7" ||
		cloud["model"] == "" || minutes == nil {
		t.Fatalf("device.released %v", released)
	}
	if !strings.HasPrefix(strings.Join(lines, "\n"), "id: ") {
		t.Fatalf("the local stream has no ids: %q", lines[:min(3, len(lines))])
	}
	// Without scope=local the merged stream cannot be resumed.
	if status, body := rawUnix(t, e.adminSocket(), "GET", "/v1/events?after=0", nil); status != 400 || !strings.Contains(string(body), "cannot be resumed") {
		t.Fatalf("the merged stream: %d %s", status, body)
	}
	// DELETE: no Device Farm again.
	if code, body := e.call(e.adminSocket(), "DELETE", "/v1/cloud/devicefarm", "", nil); code != 200 || body["configured"] != false {
		t.Fatalf("DELETE: %d %v", code, body)
	}
}
