package cmds

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
)

// printCompact prints a JSON answer as JSON.stringify(answer) does.
func printCompact(w io.Writer, answer raw) error {
	var b bytes.Buffer
	if err := json.Compact(&b, orNull(answer)); err != nil {
		return err
	}
	_, err := fmt.Fprintln(w, b.String())
	return err
}

// printIndented prints a JSON answer as JSON.stringify(answer, null, 2) does.
func printIndented(w io.Writer, answer raw) error {
	var b bytes.Buffer
	if err := json.Indent(&b, orNull(answer), "", "  "); err != nil {
		return err
	}
	_, err := fmt.Fprintln(w, b.String())
	return err
}

func orNull(answer raw) raw {
	if len(bytes.TrimSpace(answer)) == 0 {
		return raw("null")
	}
	return answer
}

// truthy is JavaScript's truthiness of a JSON value: false for an absent
// value, null, false, 0, and "".
func truthy(v raw) bool {
	switch string(bytes.TrimSpace(v)) {
	case "", "null", "false", "0", "-0", `""`:
		return false
	}
	var n float64
	if json.Unmarshal(v, &n) == nil {
		return n != 0
	}
	return true
}

// text is a JSON value as a JavaScript template literal shows it: a
// string's text, a number's digits, undefined for an absent value.
func text(v raw) string {
	v = bytes.TrimSpace(v)
	if len(v) == 0 {
		return "undefined"
	}
	var s string
	if json.Unmarshal(v, &s) == nil {
		return s
	}
	return string(v)
}
