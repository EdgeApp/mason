package cmds

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

// conditionerList is GET /api/v2/conditioners' answer, and
// conditioners.list's: one seen, one unreachable, one never read.
const conditionerList = `[
 {"id":1,"name":"UDM 10.10.7.1","host":"10.10.7.1","port":10443,"certHash":"h1","version":"2.0.0","interfaces":[],"addedAt":1,"lastSeen":1764979200000,"lastError":null},
 {"id":2,"name":"VM gateway","host":"10.10.1.17","port":10443,"certHash":"h2","version":null,"interfaces":null,"addedAt":2,"lastSeen":null,"lastError":"connect ECONNREFUSED 10.10.1.17:10443"},
 {"id":3,"name":"Twin","host":"10.0.0.3","port":10443,"certHash":"h3","version":"2.0.0","interfaces":null,"addedAt":3,"lastSeen":null,"lastError":null},
 {"id":4,"name":"Twin","host":"10.0.0.4","port":10443,"certHash":"h4","version":"2.0.0","interfaces":null,"addedAt":4,"lastSeen":null,"lastError":null}
]`

const conditionerListText = `1  UDM 10.10.7.1  10.10.7.1:10443  2.0.0  seen 2025-12-06T00:00:00Z
2  VM gateway  10.10.1.17:10443  -  unreachable: connect ECONNREFUSED 10.10.1.17:10443
3  Twin  10.0.0.3:10443  2.0.0  never seen
4  Twin  10.0.0.4:10443  2.0.0  never seen
`

const renamed = `{"id":2,"name":"Lab gateway","host":"10.10.1.17","port":10443,"certHash":"h2","version":null,"interfaces":null,"addedAt":2,"lastSeen":null,"lastError":null}`

// conditionerCase is one command over the control socket (its request and
// reply) and over HTTPS (its exchanges), with the output of each.
type conditionerCase struct {
	name     string
	argv     []string
	request  string
	reply    string
	api      []exchange
	out      string
	apiOut   string
	err      string
	apiError string
}

func TestConditionerCommands(t *testing.T) {
	list := exchange{Method: "GET", Path: "/api/v2/conditioners", Status: 200, Answer: json.RawMessage(conditionerList)}
	cases := []conditionerCase{
		{
			name:    "nodes add a conditioner",
			argv:    []string{"nodes", "add", "--address", "10.10.1.17:10443", "--key", "masonudm1:abc.def"},
			request: `{"command":"nodes.add","args":{"address":"10.10.1.17:10443","key":"masonudm1:abc.def"}}`,
			reply:   `{"ok":true,"result":{"kind":"udm-conditioner","conditioner":{"id":2,"name":"UDM 10.10.1.17","host":"10.10.1.17","port":10443,"certHash":"h2","version":"2.0.0"}}}`,
			api: []exchange{{Method: "POST", Path: "/api/v2/nodes", Body: json.RawMessage(`{"address":"10.10.1.17:10443","key":"masonudm1:abc.def"}`), Status: 201,
				Answer: json.RawMessage(`{"kind":"udm-conditioner","conditioner":{"id":2,"name":"UDM 10.10.1.17","host":"10.10.1.17","port":10443,"certHash":"h2","version":"2.0.0"}}`)}},
			out: "Paired udm-conditioner UDM 10.10.1.17 (h2) at 10.10.1.17:10443\n",
		},
		{
			name:    "nodes add refused",
			argv:    []string{"nodes", "add", "--address", "10.10.1.17:10443", "--key", "masonudm1:abc.def"},
			request: `{"command":"nodes.add","args":{"address":"10.10.1.17:10443","key":"masonudm1:abc.def"}}`,
			reply:   `{"ok":false,"error":"The conditioner at 10.10.1.17:10443 is already paired; run ` + "`mason-udm-conditioner --new-key`" + ` on the gateway, then pair with the key it prints"}`,
			api: []exchange{{Method: "POST", Path: "/api/v2/nodes", Status: 409,
				Answer: json.RawMessage(`{"error":"The conditioner at 10.10.1.17:10443 is already paired; run ` + "`mason-udm-conditioner --new-key`" + ` on the gateway, then pair with the key it prints"}`)}},
			err: "already paired; run `mason-udm-conditioner --new-key` on the gateway",
		},
		{
			name:    "list",
			argv:    []string{"conditioners", "list"},
			request: `{"command":"conditioners.list","args":{}}`,
			reply:   `{"ok":true,"result":` + conditionerList + `}`,
			api:     []exchange{list},
			out:     conditionerListText,
		},
		{
			name:    "list --json",
			argv:    []string{"conditioners", "list", "--json"},
			request: `{"command":"conditioners.list","args":{}}`,
			reply:   `{"ok":true,"result":` + conditionerList + `}`,
			api:     []exchange{list},
			out:     compact(t, json.RawMessage(conditionerList)),
		},
		{
			name:    "list none",
			argv:    []string{"conditioners", "list"},
			request: `{"command":"conditioners.list","args":{}}`,
			reply:   `{"ok":true,"result":[]}`,
			api:     []exchange{{Method: "GET", Path: "/api/v2/conditioners", Status: 200, Answer: json.RawMessage(`[]`)}},
			out:     "No conditioners are paired.\n",
		},
		{
			name:    "rename by name",
			argv:    []string{"conditioners", "rename", "VM gateway", "Lab gateway"},
			request: `{"command":"conditioners.rename","args":{"conditioner":"VM gateway","name":"Lab gateway"}}`,
			reply:   `{"ok":true,"result":` + renamed + `}`,
			api: []exchange{list, {Method: "PATCH", Path: "/api/v2/conditioners/2", Body: json.RawMessage(`{"name":"Lab gateway"}`), Status: 200,
				Answer: json.RawMessage(renamed)}},
			out: "Renamed conditioner 2 to Lab gateway\n",
		},
		{
			name:    "rename by id",
			argv:    []string{"conditioners", "rename", "2", "Lab gateway"},
			request: `{"command":"conditioners.rename","args":{"conditioner":"2","name":"Lab gateway"}}`,
			reply:   `{"ok":true,"result":` + renamed + `}`,
			api: []exchange{list, {Method: "PATCH", Path: "/api/v2/conditioners/2", Body: json.RawMessage(`{"name":"Lab gateway"}`), Status: 200,
				Answer: json.RawMessage(renamed)}},
			out: "Renamed conditioner 2 to Lab gateway\n",
		},
		{
			name:    "remove by name",
			argv:    []string{"conditioners", "remove", "VM gateway"},
			request: `{"command":"conditioners.remove","args":{"conditioner":"VM gateway"}}`,
			reply:   `{"ok":true,"result":null}`,
			api:     []exchange{list, {Method: "DELETE", Path: "/api/v2/conditioners/2", Status: 200, Answer: json.RawMessage(`null`)}},
			out:     "Removed conditioner VM gateway\n",
		},
		{
			name:    "remove by id",
			argv:    []string{"conditioners", "remove", "1"},
			request: `{"command":"conditioners.remove","args":{"conditioner":"1"}}`,
			reply:   `{"ok":true,"result":null}`,
			api:     []exchange{list, {Method: "DELETE", Path: "/api/v2/conditioners/1", Status: 200, Answer: json.RawMessage(`null`)}},
			out:     "Removed conditioner 1\n",
		},
		{
			name:    "remove refused while in use",
			argv:    []string{"conditioners", "remove", "1"},
			request: `{"command":"conditioners.remove","args":{"conditioner":"1"}}`,
			reply:   `{"ok":false,"error":"conditioner UDM 10.10.7.1 is used by 1 device: kefir/pixel; set their traffic shaping to something else first"}`,
			api: []exchange{list, {Method: "DELETE", Path: "/api/v2/conditioners/1", Status: 409,
				Answer: json.RawMessage(`{"error":"conditioner UDM 10.10.7.1 is used by 1 device: kefir/pixel; set their traffic shaping to something else first"}`)}},
			err: "is used by 1 device: kefir/pixel",
		},
		{
			name:     "remove an unknown name",
			argv:     []string{"conditioners", "remove", "Nobody"},
			request:  `{"command":"conditioners.remove","args":{"conditioner":"Nobody"}}`,
			reply:    `{"ok":false,"error":"No conditioner Nobody"}`,
			api:      []exchange{list},
			err:      "No conditioner Nobody",
			apiError: "No conditioner Nobody",
		},
		{
			name:     "rename a shared name",
			argv:     []string{"conditioners", "rename", "Twin", "One"},
			request:  `{"command":"conditioners.rename","args":{"conditioner":"Twin","name":"One"}}`,
			reply:    `{"ok":false,"error":"2 conditioners are named Twin; name one by its id"}`,
			api:      []exchange{list},
			err:      "2 conditioners are named Twin; name one by its id",
			apiError: "2 conditioners are named Twin; name one by its id",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			home := t.TempDir()
			env := []string{"HOME=" + home}
			ctl := newFakeControl(t, c.reply)
			out, err := runCmd(env, append(slices.Clone(c.argv), "--data", ctl.dir)...)
			checkOutput(t, "control", out, err, c.out, c.err)
			if reqs := ctl.requests(); len(reqs) != 1 || !jsonEqual(t, []byte(reqs[0]), []byte(c.request)) {
				t.Errorf("control requests %q, want %s", reqs, c.request)
			}
			api := newFakeAPI(t, c.api)
			apiOut := c.apiOut
			if apiOut == "" {
				apiOut = c.out
			}
			apiErr := c.apiError
			if apiErr == "" {
				apiErr = c.err
			}
			out, err = runCmd(append(env, "MASON_API_KEY=test-key"), append(slices.Clone(c.argv), "--url", api.URL, "--pin", api.pin)...)
			checkOutput(t, "https", out, err, apiOut, apiErr)
		})
	}
}

func checkOutput(t *testing.T, how, out string, err error, want, wantErr string) {
	t.Helper()
	if wantErr != "" {
		if err == nil || !strings.Contains(err.Error(), wantErr) {
			t.Errorf("%s: error %v, want %q", how, err, wantErr)
		}
		return
	}
	if err != nil || out != want {
		t.Errorf("%s: %q, %v\nwant %q", how, out, err, want)
	}
}

func TestConditionersUsage(t *testing.T) {
	for _, argv := range [][]string{{"conditioners"}, {"conditioners", "list", "extra"}, {"conditioners", "rename", "one"}, {"conditioners", "remove"}} {
		_, err := runCmd([]string{"HOME=" + t.TempDir()}, argv...)
		if exitCode(err) != 2 || !strings.Contains(err.Error(), conditionersLine) {
			t.Errorf("%v: %v (exit %d)", argv, err, exitCode(err))
		}
	}
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "conditioners", "list", "--colour"); err == nil {
		t.Error("an unknown flag is accepted")
	}
	// A pairing answer that is not an object is refused.
	ctl := newFakeControl(t, `{"ok":true,"result":[1]}`)
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "nodes", "add", "--address", "h:1", "--key", "k", "--data", ctl.dir); err == nil || !strings.Contains(err.Error(), "not an object") {
		t.Errorf("nodes add [1]: %v", err)
	}
	ctl = newFakeControl(t, `{"ok":true,"result":{"id":1}}`)
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "conditioners", "list", "--data", ctl.dir); err == nil || !strings.Contains(err.Error(), "not a list") {
		t.Errorf("conditioners list {}: %v", err)
	}
}
