package daemon

// missing.go: the refusal of a call a daemon does not have, a route or a
// command. In a Mason cluster it names the Mason version of the node that
// lacks the call and the client's. Its prefix ("no route for ", "unknown
// command ") never changes: clients and hubs match on it.

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
)

// HeaderMasonCLIVersion carries the mason CLI's version, which masond reads
// and passes to its engine (src/node/testDevices.ts).
const HeaderMasonCLIVersion = "X-Mason-Cli-Version"

// MissingBodyMax is the longest refusal body read for its message.
const MissingBodyMax = 64 << 10

const (
	noRoutePrefix        = "no route for "
	unknownCommandPrefix = "unknown command "
)

var (
	masonVersionRE = regexp.MustCompile(`^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$`)
	missingNoteRE  = regexp.MustCompile(`\((?:this node|node [a-z0-9-]+) runs Mason [^\s;()]+(; the client is mason [^\s;()]+)?\)$`)
)

// ReadMasonVersion is v when it reads as a Mason version of at most 64
// characters, else "".
func ReadMasonVersion(v string) string {
	if len(v) > 64 || !masonVersionRE.MatchString(v) {
		return ""
	}
	return v
}

// IsMissingCall reports whether msg refuses a call the daemon does not have.
func IsMissingCall(msg string) bool {
	return strings.HasPrefix(msg, noRoutePrefix) || strings.HasPrefix(msg, unknownCommandPrefix)
}

// MissingCallNames reports what the note at the end of a missing call's
// message names: the Mason version of the node that lacks the call, and the
// client's.
func MissingCallNames(msg string) (node, client bool) {
	m := missingNoteRE.FindStringSubmatch(msg)
	return m != nil, m != nil && m[1] != ""
}

// MissingCallNote is the note a missing call's message ends with: node
// ("this node", or "node <mesh name>") runs Mason version, and the client,
// when h names its version, is mason that.
func MissingCallNote(node, version string, h http.Header) string {
	note := " (" + node + " runs Mason " + version
	if cli := ReadMasonVersion(h.Get(HeaderMasonCLIVersion)); cli != "" {
		note += "; the client is mason " + cli
	}
	return note + ")"
}

// MissingCall is the USAGE a call this daemon does not have is answered
// with; masonVersion is the Mason version of its node. A daemon outside a
// Mason node has none and names none.
func MissingCall(r *http.Request, masonVersion, msg string) *Error {
	if masonVersion != "" {
		msg += MissingCallNote("this node", masonVersion, r.Header)
	}
	return Errorf(CodeUsage, "%s", msg)
}

// PeekRefusal reads body when it is at most MissingBodyMax long. A longer
// one, or one that breaks off, is not whole: rest then reads all of it,
// what was read here included.
func PeekRefusal(body io.Reader) (data []byte, rest io.Reader, whole bool) {
	data, err := io.ReadAll(io.LimitReader(body, MissingBodyMax+1))
	switch {
	case err != nil:
		return nil, io.MultiReader(bytes.NewReader(data), failedReader{err}), false
	case len(data) > MissingBodyMax:
		return nil, io.MultiReader(bytes.NewReader(data), body), false
	}
	return data, bytes.NewReader(data), true
}

type failedReader struct{ err error }

func (f failedReader) Read([]byte) (int, error) { return 0, f.err }

// RewriteRefusal passes the message of a refusal's JSON body through
// rewrite: the daemon's {"error":{"message":…}} or masond's {"error":"…"}.
// Every other byte stays as it was, and so does a body with no message.
func RewriteRefusal(body []byte, rewrite func(string) string) []byte {
	start, end, ok := jsonField(body, 0, "error")
	if ok && body[start] == '{' {
		start, end, ok = jsonField(body[:end], start, "message")
	}
	var msg string
	if !ok || json.Unmarshal(body[start:end], &msg) != nil {
		return body
	}
	next := rewrite(msg)
	if next == msg {
		return body
	}
	var text bytes.Buffer
	enc := json.NewEncoder(&text)
	enc.SetEscapeHTML(false)
	if enc.Encode(next) != nil {
		return body
	}
	return bytes.Join([][]byte{body[:start], bytes.TrimSpace(text.Bytes()), body[end:]}, nil)
}

var errNoField = errors.New("no such field")

// jsonField finds the value of key in the JSON object that starts at from
// in data: data[start:end].
func jsonField(data []byte, from int, key string) (start, end int, ok bool) {
	dec := json.NewDecoder(bytes.NewReader(data[from:]))
	find := func() error {
		if t, err := dec.Token(); err != nil || t != json.Delim('{') {
			return errNoField
		}
		for dec.More() {
			name, err := dec.Token()
			if err != nil {
				return err
			}
			var value json.RawMessage
			if err := dec.Decode(&value); err != nil {
				return err
			}
			if name == key {
				end = from + int(dec.InputOffset())
				start = end - len(value)
				return nil
			}
		}
		return errNoField
	}
	if find() != nil {
		return 0, 0, false
	}
	return start, end, true
}
