// Package forward is the mason CLI's port-forward broker: one process per
// OS user, master URL, API key and holder session, which holds a single WebSocket to the
// master for every forward its callers add. It carries each connection a
// leased device makes to the forward's loopback port on this machine or, for
// a forward toward the device, listens on such a port itself and carries
// each connection made there to the forward's target on the device.
//
// `mason forward add|ls|rm|status` reach the broker over a unix socket in
// ~/.mason/forward/, starting it when none answers; `mason forward broker`
// is the broker itself. The wire format both ends speak is
// pkg/forward/wire: an outer yamux session over the WebSocket, one stream
// per forward that opens with a wire.Header, and an inner yamux session per
// forward with one stream per connection.
package forward

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
)

// Paths are one broker's files: the socket its callers reach it on, the
// lock it holds for its whole life, and its log.
type Paths struct {
	Dir  string
	Sock string
	Lock string
	Log  string
}

// KeyFingerprint is how a broker's key enters its name: the hex SHA-256 of
// the key, so the key itself is never written into a path.
func KeyFingerprint(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// PathsFor are the files of the broker for masterURL and key under home:
// <home>/.mason/forward/<h>.{sock,lock,log}, where <h> is the first 12 hex
// digits of sha256(masterURL + "\x00" + KeyFingerprint(key)), or, for a
// master known by its pin, of that with "\x00" + pin at the end: a broker
// keeps the pin it started with, so a corrected one needs another. Under a
// holder session its id follows, after "\x00holder\x00": a lease taken under
// a session is used under it alone, so each session's broker is its own.
func PathsFor(home, masterURL, key, pin, holderID string) Paths {
	name := masterURL + "\x00" + KeyFingerprint(key)
	if pin != "" {
		name += "\x00" + pin
	}
	if holderID != "" {
		name += "\x00holder\x00" + holderID
	}
	sum := sha256.Sum256([]byte(name))
	h := hex.EncodeToString(sum[:])[:12]
	dir := filepath.Join(home, ".mason", "forward")
	return Paths{
		Dir:  dir,
		Sock: filepath.Join(dir, h+".sock"),
		Lock: filepath.Join(dir, h+".lock"),
		Log:  filepath.Join(dir, h+".log"),
	}
}

// ensureDir makes the directory, mode 0700 even when it already existed
// with a looser one.
func (p Paths) ensureDir() error {
	if err := os.MkdirAll(p.Dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(p.Dir, 0o700)
}
