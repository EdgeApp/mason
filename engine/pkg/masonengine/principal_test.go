package masonengine

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

type golden struct {
	Key     string           `json:"key"`
	Payload daemon.Principal `json:"payload"`
	Now     int64            `json:"now"`
	Header  string           `json:"header"`
}

func readGolden(t *testing.T) (golden, []byte) {
	t.Helper()
	raw, err := os.ReadFile("testdata/principal.json")
	if err != nil {
		t.Fatal(err)
	}
	var g golden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	key, err := hex.DecodeString(g.Key)
	if err != nil || len(key) != KeySize {
		t.Fatalf("golden key: %v", err)
	}
	return g, key
}

func TestPrincipal_Golden(t *testing.T) {
	g, key := readGolden(t)
	if h := SignPrincipal(key, g.Payload); h != g.Header {
		t.Fatalf("SignPrincipal = %q; golden %q", h, g.Header)
	}
	p, err := VerifyPrincipal(key, g.Payload.Node, g.Header, time.Unix(g.Now, 0))
	if err != nil || !reflect.DeepEqual(*p, g.Payload) {
		t.Fatalf("VerifyPrincipal = %+v, %v", p, err)
	}
	// The payload's fields are in the signer's order.
	payload, _ := b64.DecodeString(strings.Split(g.Header, ".")[1])
	if !strings.HasPrefix(string(payload), `{"sub":"key:7","role":"developer","perms":["testDevices.read","testDevices.lease"],"node":"scratch","iat":`) {
		t.Fatalf("payload %s", payload)
	}
}

func TestPrincipal_Perms(t *testing.T) {
	g, key := readGolden(t)
	now := time.Unix(g.Now, 0)
	raw := func(perms string) string {
		return signPayload(key, []byte(`{"sub":"key:7","role":"developer"`+perms+`,"node":"scratch","iat":1764540000,"exp":1764540060}`))
	}
	for name, c := range map[string]struct{ perms, reason string }{
		"missing":     {"", "principal has no perms"},
		"null":        {`,"perms":null`, "principal has no perms"},
		"a string":    {`,"perms":"testDevices.shell"`, "principal has no perms"},
		"an object":   {`,"perms":{"testDevices.shell":true}`, "principal has no perms"},
		"not strings": {`,"perms":[1,2]`, "perms is not a list of names"},
	} {
		if p, err := VerifyPrincipal(key, "scratch", raw(c.perms), now); err == nil || p != nil || err.Error() != c.reason {
			t.Errorf("%s: %+v %v, want %q", name, p, err, c.reason)
		}
	}
	// An empty list is no permission; an unknown name and a repeat are dropped.
	p, err := VerifyPrincipal(key, "scratch", raw(`,"perms":[]`), now)
	if err != nil || p.Perms == nil || len(p.Perms) != 0 || p.Has(daemon.PermTestDevicesRead) {
		t.Fatalf("empty: %+v %v", p, err)
	}
	p, err = VerifyPrincipal(key, "scratch", raw(`,"perms":["testDevices.shell","testDevices.future","builds.read","testDevices.shell","testDevices.manage"]`), now)
	if err != nil || !reflect.DeepEqual(p.Perms, []string{"testDevices.shell", "testDevices.manage"}) || !p.Has("testDevices.shell") || p.Has("testDevices.future") {
		t.Fatalf("filtered: %+v %v", p, err)
	}
	// SignPrincipal sends no perms as [], which verifies.
	h := SignPrincipal(key, daemon.Principal{Sub: "key:7", Role: "developer", Node: "scratch", IssuedAt: 1764540000, Expires: 1764540060})
	if p, err := VerifyPrincipal(key, "scratch", h, now); err != nil || len(p.Perms) != 0 || p.Perms == nil {
		t.Fatalf("nil perms: %+v %v", p, err)
	}
	if (*daemon.Principal)(nil).Has(daemon.PermTestDevicesRead) {
		t.Fatal("a nil principal has a permission")
	}
}

func TestPrincipal_Refusals(t *testing.T) {
	g, key := readGolden(t)
	now := time.Unix(g.Now, 0)
	good := g.Payload
	sign := func(p daemon.Principal) string { return SignPrincipal(key, p) }
	with := func(f func(*daemon.Principal)) string {
		p := good
		f(&p)
		return sign(p)
	}
	parts := strings.Split(g.Header, ".")
	flipped := []byte(parts[2])
	if flipped[0] == 'A' {
		flipped[0] = 'B'
	} else {
		flipped[0] = 'A'
	}
	otherKey := make([]byte, KeySize)
	otherSigned := SignPrincipal(otherKey, good)
	cases := []struct {
		name, header, node, reason string
		at                         time.Time
	}{
		{"wrong mac", parts[0] + "." + parts[1] + "." + string(flipped), "", "signature does not match", now},
		{"another key", otherSigned, "", "signature does not match", now},
		{"two parts", parts[0] + "." + parts[1], "", "want v1.<payload>.<mac>", now},
		{"four parts", g.Header + ".x", "", "want v1.<payload>.<mac>", now},
		{"truncated mac", parts[0] + "." + parts[1] + "." + parts[2][:10], "", "signature does not match", now},
		{"empty mac", parts[0] + "." + parts[1] + ".", "", "mac is not base64url", now},
		{"mac not base64url", parts[0] + "." + parts[1] + ".a+b/c=", "", "mac is not base64url", now},
		{"payload not base64url", parts[0] + ".a+b/c=." + parts[2], "", "payload is not base64url", now},
		{"empty payload", parts[0] + ".." + parts[2], "", "payload is not base64url", now},
		{"version", "v2." + parts[1] + "." + parts[2], "", `version "v2" is not v1`, now},
		{"bad json", signPayload(key, []byte("{not json")), "", "payload is not JSON", now},
		{"no sub", with(func(p *daemon.Principal) { p.Sub = "" }), "", "no sub", now},
		{"other sub", with(func(p *daemon.Principal) { p.Sub = "host:7" }), "", "neither account:<id> nor key:<id>", now},
		{"unknown role", with(func(p *daemon.Principal) { p.Role = "owner" }), "", `unknown role "owner"`, now},
		{"expired", g.Header, "", "expired", time.Unix(good.Expires, 0)},
		{"too long", with(func(p *daemon.Principal) { p.Expires = p.IssuedAt + 121 }), "", "more than 120 s after iat", now},
		{"from the future", with(func(p *daemon.Principal) { p.IssuedAt = g.Now + 31; p.Expires = g.Now + 90 }), "", "more than 30 s ahead", now},
		{"another node", g.Header, "lab", `signed for node "scratch", not "lab"`, now},
	}
	for _, c := range cases {
		node := c.node
		if node == "" {
			node = good.Node
		}
		p, err := VerifyPrincipal(key, node, c.header, c.at)
		if err == nil || p != nil {
			t.Errorf("%s: accepted %+v", c.name, p)
			continue
		}
		if !strings.Contains(err.Error(), c.reason) {
			t.Errorf("%s: %q, want %q", c.name, err, c.reason)
		}
		if strings.Contains(err.Error(), g.Key) || strings.Contains(err.Error(), parts[2]) || (len(c.header) > 0 && strings.Contains(err.Error(), c.header)) {
			t.Errorf("%s: the reason holds a secret: %q", c.name, err)
		}
	}
	// At the edges: 120 s and 30 s pass.
	if _, err := VerifyPrincipal(key, good.Node, with(func(p *daemon.Principal) { p.Expires = p.IssuedAt + 120 }), now); err != nil {
		t.Errorf("120 s: %v", err)
	}
	if _, err := VerifyPrincipal(key, good.Node, with(func(p *daemon.Principal) { p.IssuedAt = g.Now + 30; p.Expires = g.Now + 90 }), now); err != nil {
		t.Errorf("30 s ahead: %v", err)
	}
	for _, role := range []string{"tester", "developer", "manager", "admin"} {
		if _, err := VerifyPrincipal(key, good.Node, with(func(p *daemon.Principal) { p.Role = role; p.Sub = "account:3" }), now); err != nil {
			t.Errorf("role %s: %v", role, err)
		}
	}
	if long := truncate(strings.Repeat("x", 100)); len(long) > 70 {
		t.Errorf("truncate: %d", len(long))
	}
}

func TestPrincipal_CompareIsHMACEqual(t *testing.T) {
	// The MAC is compared in constant time (hmac.Equal); a guard that the
	// code keeps calling it.
	src, err := os.ReadFile("principal.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "hmac.Equal(mac, principalMAC(key, parts[1]))") {
		t.Fatal("VerifyPrincipal no longer compares with hmac.Equal")
	}
}

// The client's address and label verify and come back cleaned by the lease
// label's rule; a principal without them (P4's signer) still verifies.
func TestPrincipal_AddrAndLabel(t *testing.T) {
	g, key := readGolden(t)
	now := time.Unix(g.Now, 0)
	p := g.Payload
	p.Addr, p.Label = "192.0.2.10", "e1"
	got, err := VerifyPrincipal(key, p.Node, SignPrincipal(key, p), now)
	if err != nil || got.Addr != "192.0.2.10" || got.Label != "e1" {
		t.Fatalf("addr and label: %+v %v", got, err)
	}
	for in, want := range map[string]string{
		"\x07ci\trun\n":                "cirun",
		"  padded  ":                   "padded",
		strings.Repeat("a", 70):        strings.Repeat("a", 64),
		strings.Repeat("é", 70):        strings.Repeat("é", 64),
		strings.Repeat("b", 63) + "😀x": strings.Repeat("b", 63) + "😀",
		"":                             "",
	} {
		p.Label = in
		got, err := VerifyPrincipal(key, p.Node, SignPrincipal(key, p), now)
		if err != nil || got.Label != want || got.Label != daemon.LeaseLabel(in) {
			t.Errorf("label %q: %q %v", in, got.Label, err)
		}
	}
	got, err = VerifyPrincipal(key, g.Payload.Node, g.Header, now)
	if err != nil || got.Addr != "" || got.Label != "" {
		t.Fatalf("without them: %+v %v", got, err)
	}
}

// The testdata/clientlabels.json pairs, which masond's TypeScript
// clientLabel checks too: a label signed into a principal verifies as
// daemon.LeaseLabel cleans it.
func TestPrincipal_ClientLabelTable(t *testing.T) {
	raw, err := os.ReadFile("testdata/clientlabels.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Labels []struct{ In, Out string } `json:"labels"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Labels) == 0 {
		t.Fatalf("clientlabels.json: %v", err)
	}
	g, key := readGolden(t)
	now := time.Unix(g.Now, 0)
	p := g.Payload
	for _, pair := range doc.Labels {
		if got := daemon.LeaseLabel(pair.In); got != pair.Out {
			t.Errorf("LeaseLabel(%q) = %q, want %q", pair.In, got, pair.Out)
		}
		p.Label = pair.In
		got, err := VerifyPrincipal(key, p.Node, SignPrincipal(key, p), now)
		if err != nil || got.Label != pair.Out {
			t.Errorf("label %q: %q %v", pair.In, got.Label, err)
		}
	}
}

// A holder session's id verifies as signed; a malformed one is dropped, not
// refused.
func TestPrincipal_HolderID(t *testing.T) {
	g, key := readGolden(t)
	now := time.Unix(g.Now, 0)
	const good = "hs_0123456789abcdefghijklmnop"
	for hid, want := range map[string]string{
		good:                  good,
		"":                    "",
		"hs_short":            "",
		good + "x":            "",
		strings.ToUpper(good): "",
		"x" + good:            "",
		good + "\n":           "",
	} {
		p := g.Payload
		p.HolderID = hid
		got, err := VerifyPrincipal(key, p.Node, SignPrincipal(key, p), now)
		if err != nil || got.HolderID != want {
			t.Errorf("hid %q: %+v %v", hid, got, err)
		}
	}
	// As masond writes it.
	raw, err := json.Marshal(daemon.Principal{HolderID: good})
	if err != nil || !strings.HasSuffix(string(raw), `"exp":0,"hid":"`+good+`"}`) {
		t.Fatalf("%s %v", raw, err)
	}
}
