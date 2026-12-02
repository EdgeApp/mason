package netshape

import "testing"

// A {{secret:NAME}} placeholder anywhere in a call (its URL, a header, or
// any string of its JSON body, however deeply nested) makes the call need
// the secrets file.
func TestUsesSecrets_BodyShapes(t *testing.T) {
	const p = "{{secret:ROUTER_TOKEN}}"
	for _, tc := range []struct {
		name string
		call Call
		want bool
	}{
		{"nothing", Call{URL: "https://router/set"}, false},
		{"url", Call{URL: "https://router/set?token=" + p}, true},
		{"header", Call{URL: "https://router/set", Headers: map[string]string{"Accept": "json", "Authorization": "Bearer " + p}}, true},
		{"plain headers", Call{URL: "https://router/set", Headers: map[string]string{"Accept": "json"}}, false},
		{"body string", Call{Body: "token=" + p}, true},
		{"plain body string", Call{Body: "token=${mbit}"}, false},
		{"nested map", Call{Body: map[string]any{"outer": map[string]any{"inner": p}}}, true},
		{"plain nested map", Call{Body: map[string]any{"outer": map[string]any{"inner": "x", "n": 2.0}}}, false},
		{"array", Call{Body: []any{"a", p}}, true},
		{"plain array", Call{Body: []any{"a", 1.0, true, nil}}, false},
		{"array of maps", Call{Body: []any{map[string]any{"a": "x"}, map[string]any{"b": []any{p}}}}, true},
		{"plain array of maps", Call{Body: []any{map[string]any{"a": "x"}, map[string]any{"b": []any{"y"}}}}, false},
		{"number body", Call{Body: 3.0}, false},
		{"nil body", Call{}, false},
		{"malformed placeholder still counts", Call{Body: map[string]any{"k": "{{secret:bad name}}"}}, true},
		{"unclosed placeholder", Call{Body: "{{secret:ROUTER_TOKEN"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := usesSecrets(&tc.call); got != tc.want {
				t.Fatalf("usesSecrets = %t, want %t", got, tc.want)
			}
			if got := bodyUsesSecrets(tc.call.Body); tc.call.URL == "" && tc.call.Headers == nil && got != tc.want {
				t.Fatalf("bodyUsesSecrets = %t, want %t", got, tc.want)
			}
		})
	}
}
