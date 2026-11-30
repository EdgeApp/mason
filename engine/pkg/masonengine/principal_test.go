package masonengine

import (
	"encoding/hex"
	"encoding/json"
	"os"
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
	if err != nil || *p != g.Payload {
		t.Fatalf("VerifyPrincipal = %+v, %v", p, err)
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
