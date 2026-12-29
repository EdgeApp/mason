package daemon

import (
	"strings"
	"testing"
)

// U1: the targets a forward toward the device may name.
func TestParseForwardTarget(t *testing.T) {
	long := strings.Repeat("n", 107)
	for v, want := range map[string]ForwardTarget{
		"tcp:1":                 {Kind: "tcp", Port: 1},
		"tcp:65535":             {Kind: "tcp", Port: 65535},
		"localabstract:a:b/c ":  {Kind: "localabstract", Name: "a:b/c "},
		"localabstract:" + long: {Kind: "localabstract", Name: long},
		"devtools":              {Kind: "devtools"},
	} {
		if got, e := ParseForwardTarget(v); e != nil || got != want {
			t.Errorf("%q: %+v %v", v, got, e)
		}
	}
	for _, v := range []string{"", "tcp", "tcp:", "tcp:0", "tcp:70000", "tcp:-1", "tcp:+80", "tcp:080", "tcp:80 ", "tcp:1:2", "TCP:80",
		"localabstract", "localabstract:", "localabstract:" + long + "n", "localabstract:a\x00b", "devtools:x", "devtools:", "udp:53", "localfilesystem:/x"} {
		if _, e := ParseForwardTarget(v); e == nil || e.Code != CodeUsage || e.Details["field"] != "target" {
			t.Errorf("%q: %v", v, e)
		}
	}
}

func TestForwardRequest_Check(t *testing.T) {
	for _, c := range []struct {
		req      ForwardRequest
		toDevice bool
		field    any
	}{
		{ForwardRequest{}, false, nil},
		{ForwardRequest{Direction: "toAgent"}, false, nil},
		{ForwardRequest{Direction: "toDevice", Target: "tcp:80"}, true, nil},
		{ForwardRequest{Direction: "toDevice"}, true, "target"},
		{ForwardRequest{Direction: "toDevice", Target: "tcp:0"}, true, "target"},
		{ForwardRequest{Target: "tcp:80"}, false, "target"},
		{ForwardRequest{Direction: "todevice", Target: "tcp:80"}, false, "direction"},
	} {
		toDevice, target, e := c.req.Check()
		if toDevice != c.toDevice || (e == nil) != (c.field == nil) || (e != nil && (e.Code != CodeUsage || e.Details["field"] != c.field)) {
			t.Errorf("%+v: %v %v", c.req, toDevice, e)
		}
		if e == nil && toDevice && target.Port != 80 {
			t.Errorf("%+v: %+v", c.req, target)
		}
	}
}
