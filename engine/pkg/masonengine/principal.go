// Package masonengine is Mason's engine: `mason-engine serve`, the device
// daemon masond supervises, on an admin socket and a front socket.
package masonengine

// principal.go: the X-Mason-Principal header masond signs and the front
// socket verifies.
//
//	X-Mason-Principal: v1.<payload>.<mac>
//
// Both parts are base64url without padding. payload is JSON
// {"sub","role","perms","node","iat","exp"}; mac is HMAC-SHA256, keyed by
// the 32-byte principal key, over "mason-principal-v1\n" followed by the
// payload's base64url text. perms is the caller's testDevices.*
// permissions, a JSON array (possibly empty).

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

const (
	principalVersion = "v1"
	principalContext = "mason-principal-v1\n"
	// KeySize is the principal key's length in bytes.
	KeySize = 32
	// maxLifetime is the longest exp - iat a header may carry, and
	// maxSkew how far ahead of this clock its iat may be.
	maxLifetime = 120 * time.Second
	maxSkew     = 30 * time.Second
)

var roles = map[string]bool{"tester": true, "developer": true, "manager": true, "admin": true}

var b64 = base64.RawURLEncoding

func principalMAC(key []byte, payload string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(principalContext))
	m.Write([]byte(payload))
	return m.Sum(nil)
}

// SignPrincipal makes the header for p with key (what masond does; the Go
// tests use it as a signing proxy would). No Perms is sent as [].
func SignPrincipal(key []byte, p daemon.Principal) string {
	if p.Perms == nil {
		p.Perms = []string{}
	}
	raw, _ := json.Marshal(p) // a struct of strings, a []string and ints always encodes
	return signPayload(key, raw)
}

func signPayload(key, raw []byte) string {
	payload := b64.EncodeToString(raw)
	return principalVersion + "." + payload + "." + b64.EncodeToString(principalMAC(key, payload))
}

// VerifyPrincipal checks header against key, for the node named node, at
// now. It is daemon.Config's VerifyPrincipal. Its error names the check
// that failed, never the key or the MAC.
func VerifyPrincipal(key []byte, node, header string, now time.Time) (*daemon.Principal, error) {
	parts := strings.Split(header, ".")
	if len(parts) != 3 {
		return nil, errors.New("want v1.<payload>.<mac>")
	}
	if parts[0] != principalVersion {
		return nil, fmt.Errorf("version %q is not %s", truncate(parts[0]), principalVersion)
	}
	raw, err := b64.DecodeString(parts[1])
	if err != nil || parts[1] == "" {
		return nil, errors.New("the payload is not base64url")
	}
	mac, err := b64.DecodeString(parts[2])
	if err != nil || parts[2] == "" {
		return nil, errors.New("the mac is not base64url")
	}
	if !hmac.Equal(mac, principalMAC(key, parts[1])) {
		return nil, errors.New("the signature does not match")
	}
	var payload struct {
		daemon.Principal
		// Perms is read apart, so a payload without it is refused.
		Perms json.RawMessage `json:"perms"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, errors.New("the payload is not JSON")
	}
	p := payload.Principal
	if perms := bytes.TrimSpace(payload.Perms); len(perms) == 0 || perms[0] != '[' {
		return nil, errors.New("principal has no perms")
	}
	var names []string
	if err := json.Unmarshal(payload.Perms, &names); err != nil {
		return nil, errors.New("perms is not a list of names")
	}
	// A name this engine does not know is dropped, not refused: a newer
	// signer may add one.
	p.Perms = []string{}
	for _, name := range names {
		if slices.Contains(daemon.TestDevicePerms, name) && !slices.Contains(p.Perms, name) {
			p.Perms = append(p.Perms, name)
		}
	}
	if !strings.HasPrefix(p.Sub, "account:") && !strings.HasPrefix(p.Sub, "key:") {
		if p.Sub == "" {
			return nil, errors.New("no sub")
		}
		return nil, fmt.Errorf("sub %q is neither account:<id> nor key:<id>", truncate(p.Sub))
	}
	if !roles[p.Role] {
		return nil, fmt.Errorf("unknown role %q", truncate(p.Role))
	}
	t := now.Unix()
	switch {
	case p.Expires <= t:
		return nil, errors.New("expired")
	case p.Expires-p.IssuedAt > int64(maxLifetime/time.Second):
		return nil, fmt.Errorf("exp is more than %d s after iat", int64(maxLifetime/time.Second))
	case p.IssuedAt > t+int64(maxSkew/time.Second):
		return nil, fmt.Errorf("iat is more than %d s ahead of this clock", int64(maxSkew/time.Second))
	case p.Node != node:
		return nil, fmt.Errorf("signed for node %q, not %q", truncate(p.Node), node)
	}
	// The client's label and address reach the audit records: cleaned by
	// the lease label's rule whatever the signer sent (control characters
	// dropped, trimmed, at most 64 characters).
	p.Label, p.Addr = daemon.LeaseLabel(p.Label), daemon.LeaseLabel(p.Addr)
	// A malformed holder id is dropped, as an unknown permission is: the
	// request is then its key's, under no holder session.
	if !daemon.ValidHolderID(p.HolderID) {
		p.HolderID = ""
	}
	return &p, nil
}

// truncate keeps a quoted value in a refusal short.
func truncate(s string) string {
	if len(s) > 64 {
		return s[:64] + "…"
	}
	return s
}
