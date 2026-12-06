package cmds

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"regexp"
	"strconv"
	"strings"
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

// keepKeys is a JSON object with only the members keep accepts, in the
// order the node wrote them. Anything but an object is returned as it is.
func keepKeys(answer raw, keep func(string) bool) (raw, error) {
	d := json.NewDecoder(bytes.NewReader(answer))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return answer, nil
	}
	var out bytes.Buffer
	out.WriteByte('{')
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return nil, err
		}
		var value raw
		if err := d.Decode(&value); err != nil {
			return nil, err
		}
		key, _ := t.(string)
		if !keep(key) {
			continue
		}
		if out.Len() > 1 {
			out.WriteByte(',')
		}
		// The name as JSON.stringify writes it: no HTML escapes.
		enc := json.NewEncoder(&out)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(key); err != nil {
			return nil, err
		}
		out.Truncate(out.Len() - 1) // Encode's newline
		out.WriteByte(':')
		out.Write(value)
	}
	out.WriteByte('}')
	return out.Bytes(), nil
}

// keepEach applies keepKeys to each element of a JSON array. Anything but
// an array is returned as it is.
func keepEach(answer raw, keep func(string) bool) (raw, error) {
	var list []raw
	if json.Unmarshal(answer, &list) != nil || list == nil {
		return answer, nil
	}
	var out bytes.Buffer
	out.WriteByte('[')
	for i, e := range list {
		kept, err := keepKeys(e, keep)
		if err != nil {
			return nil, err
		}
		if i > 0 {
			out.WriteByte(',')
		}
		out.Write(kept)
	}
	out.WriteByte(']')
	return out.Bytes(), nil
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

// nullish is JavaScript's `v == null`: an absent value or null.
func nullish(v raw) bool { return isNull(v) }

func isNull(v raw) bool {
	s := string(bytes.TrimSpace(v))
	return s == "" || s == "null"
}

// isString reports whether v is the JSON string s (JavaScript's `v === s`).
func isString(v raw, s string) bool {
	var got string
	return len(bytes.TrimSpace(v)) != 0 && !isNull(v) && json.Unmarshal(v, &got) == nil && got == s
}

// text is a JSON value as a JavaScript template literal or String() shows
// it: a string's text, a number's digits, null, undefined for an absent
// value, an array's elements joined by commas.
func text(v raw) string {
	v = bytes.TrimSpace(v)
	if len(v) == 0 {
		return "undefined"
	}
	d := json.NewDecoder(bytes.NewReader(v))
	d.UseNumber()
	var x any
	if d.Decode(&x) != nil {
		return string(v)
	}
	return jsString(x)
}

func jsString(x any) string {
	switch t := x.(type) {
	case nil:
		return "null"
	case string:
		return t
	case bool:
		return strconv.FormatBool(t)
	case json.Number:
		// The node wrote it with JSON.stringify, whose digits are String(n)'s.
		return t.String()
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// textOr is `${v ?? or}`.
func textOr(v raw, or string) string {
	if nullish(v) {
		return or
	}
	return text(v)
}

// toFixed is JavaScript's Number.prototype.toFixed: the exact value
// rounded half away from zero to digits places.
func toFixed(x float64, digits int) string {
	if math.IsNaN(x) {
		return "NaN"
	}
	if math.Abs(x) >= 1e21 {
		return jsNumberText(x)
	}
	sign := ""
	if x < 0 {
		sign, x = "-", -x
	}
	r := new(big.Rat).SetFloat64(x)
	r.Mul(r, new(big.Rat).SetInt(new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(digits)), nil)))
	r.Add(r, big.NewRat(1, 2))
	s := new(big.Int).Quo(r.Num(), r.Denom()).String()
	if digits == 0 {
		return sign + s
	}
	if len(s) <= digits {
		s = strings.Repeat("0", digits-len(s)+1) + s
	}
	return sign + s[:len(s)-digits] + "." + s[len(s)-digits:]
}

var jsDecimal = regexp.MustCompile(`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$`)

// jsNumber is JavaScript's Number(s), as JSON: NaN and the infinities are
// null, as JSON.stringify writes them.
func jsNumber(s string) raw {
	s = strings.TrimSpace(s)
	var f float64
	switch {
	case s == "":
		f = 0
	case len(s) > 2 && s[0] == '0' && strings.ContainsRune("xXoObB", rune(s[1])):
		n, ok := new(big.Int).SetString(s[2:], map[byte]int{'x': 16, 'o': 8, 'b': 2}[s[1]|0x20])
		if !ok {
			return raw("null")
		}
		f, _ = new(big.Float).SetInt(n).Float64()
	case jsDecimal.MatchString(s):
		f, _ = strconv.ParseFloat(s, 64)
	default:
		return raw("null")
	}
	if math.IsInf(f, 0) || math.IsNaN(f) {
		return raw("null")
	}
	return raw(jsNumberText(f))
}

// jsNumberText is String(f) for a finite number.
func jsNumberText(f float64) string {
	if f == 0 {
		return "0"
	}
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, exp, _ := strings.Cut(e, "e")
	n, _ := strconv.Atoi(exp)
	if n >= -6 && n < 21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	sign := "+"
	if n < 0 {
		sign, n = "-", -n
	}
	return mant + "e" + sign + strconv.Itoa(n)
}

// readJSON reads a JSON file, as lib/cli.js's JSON.parse(readFileSync(…)).
func readJSON(file string) (raw, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	value := raw(bytes.TrimSpace(data))
	if !json.Valid(value) {
		return nil, fmt.Errorf("%s is not JSON", file)
	}
	return value, nil
}
