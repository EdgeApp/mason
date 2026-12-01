// Package tlspin trusts a TLS server by its leaf certificate's public key,
// as curl's --pinnedpubkey does: sha256//<base64 SHA-256 of the SPKI>. The
// mason CLI's own client (pkg/mason/client) and the engine's client for a
// node's /api/v2/test-devices (pkg/daemon) share it.
package tlspin

import (
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"regexp"
)

var pattern = regexp.MustCompile(`^sha256//[A-Za-z0-9+/]{43}=$`)

// ErrMismatch is a TLS peer whose public key is not the pinned one.
var ErrMismatch = errors.New("the server certificate does not match the pin")

// Check validates a pin's format.
func Check(pin string) error {
	if !pattern.MatchString(pin) {
		return errors.New("expected a pin like sha256//<base64 SHA-256>")
	}
	return nil
}

// Of is the pin of a certificate's public key.
func Of(rawSubjectPublicKeyInfo []byte) string {
	sum := sha256.Sum256(rawSubjectPublicKeyInfo)
	return "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
}

// Config is the TLS configuration that trusts only pin, for a request to
// origin. A pin needs an https origin: over http:// no handshake runs, so
// nothing would check it and the key would go out in the clear.
func Config(origin, pin string) (*tls.Config, error) {
	if err := Check(pin); err != nil {
		return nil, err
	}
	if u, err := url.Parse(origin); err != nil || u.Scheme != "https" {
		return nil, fmt.Errorf("a pin needs an https origin, not %s", origin)
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		// The pin replaces the chain: VerifyConnection checks the key.
		InsecureSkipVerify: true, //nolint:gosec
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 || Of(cs.PeerCertificates[0].RawSubjectPublicKeyInfo) != pin {
				return ErrMismatch
			}
			return nil
		},
	}, nil
}
