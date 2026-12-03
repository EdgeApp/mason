// Package sshstore is the mason CLI's SSH store, ~/.mason/ssh: the client
// key pair, the certificates a master signed for it (per target, API key
// and machine), and the relays' host keys.
//
//	id_ed25519, id_ed25519.pub                  made once, 0600
//	certs/<target>/<key tag>/<machine>-cert.pub one per key and machine
//	known_hosts                                 one line per target, for mason-relay-<target>
//
// Every path it answers is absolute and built from the home it is given
// (the command's $HOME), never from ~ or the passwd entry.
package sshstore

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// KeyFile is the client's private key's name in the store.
const KeyFile = "id_ed25519"

// Renew is how long a stored certificate must still be valid to be used:
// with less left, it is traded again.
const Renew = time.Hour

// Dir is the store under home: <home>/.mason/ssh.
func Dir(home string) string { return filepath.Join(home, ".mason", "ssh") }

// KeyTag is the tag of an API key token: the first 16 hex digits of its
// SHA-256. A certificate lives under its key's tag, so the store never
// holds the token and two keys never share a certificate.
func KeyTag(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])[:16]
}

// Alias is the HostKeyAlias of a target's relay in known_hosts.
func Alias(target string) string { return "mason-relay-" + target }

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// URLName is the name an endpoint given by origin alone (--url, MASON_URL)
// is stored under: url-<host>-<port>, https://127.0.0.1:19401 being
// url-127.0.0.1-19401 and https://mason.example being
// url-mason.example-443.
func URLName(origin string) string {
	u, err := url.Parse(origin)
	if err != nil || u.Hostname() == "" {
		return "url-" + strings.Trim(unsafeName.ReplaceAllString(origin, "-"), "-")
	}
	port := u.Port()
	if port == "" {
		port = "443"
		if u.Scheme == "http" {
			port = "80"
		}
	}
	return "url-" + strings.Trim(unsafeName.ReplaceAllString(u.Hostname(), "-"), "-") + "-" + port
}

// CertPath is where the certificate of key tag for machine id on target
// is kept.
func CertPath(dir, target, tag, id string) string {
	return filepath.Join(dir, "certs", target, tag, id+"-cert.pub")
}

// Key is the store's client key, made once: its public key. A private key
// already there is kept; another process making one at the same time
// leaves one of the two, which both then use.
func Key(dir string) (ssh.PublicKey, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, KeyFile)
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		data, err = makeKey(path)
	}
	if err != nil {
		return nil, err
	}
	signer, err := ssh.ParsePrivateKey(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	pub := signer.PublicKey()
	line := ssh.MarshalAuthorizedKey(pub)
	if old, err := os.ReadFile(path + ".pub"); err != nil || !bytes.Equal(old, line) {
		if err := writeFile(path+".pub", line); err != nil {
			return nil, err
		}
	}
	return pub, nil
}

// makeKey writes a new ed25519 key at path, OpenSSH's private key format,
// 0600, unless one appeared there meanwhile, and answers the key there.
func makeKey(path string) ([]byte, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	block, err := ssh.MarshalPrivateKey(priv, "mason")
	if err != nil {
		return nil, err
	}
	tmp, err := temp(path, pem.EncodeToMemory(block))
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp)
	// A link, unlike a rename, never replaces a key another process made.
	if err := os.Link(tmp, path); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	return os.ReadFile(path)
}

// Cert is the certificate at path when it is one for pub, names id among
// its principals (or names none) and is valid for at least Renew after
// now; else nil.
func Cert(path string, pub ssh.PublicKey, id string, now time.Time) *ssh.Certificate {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	cert, err := ParseCert(data, pub, id)
	if err != nil || !Fresh(cert, now) {
		return nil
	}
	return cert
}

// Fresh reports a certificate valid for at least Renew after now.
func Fresh(cert *ssh.Certificate, now time.Time) bool {
	// CertTimeInfinity, and any time past int64's seconds, never ends.
	if cert.ValidBefore > uint64(1<<62) {
		return true
	}
	return time.Unix(int64(cert.ValidBefore), 0).Sub(now) >= Renew
}

// ParseCert reads a certificate line, ssh-ed25519-cert-v01@openssh.com
// AAAA… [comment], and checks it is a user certificate for pub that names
// id among its principals (or names none).
func ParseCert(line []byte, pub ssh.PublicKey, id string) (*ssh.Certificate, error) {
	key, _, _, _, err := ssh.ParseAuthorizedKey(line)
	if err != nil {
		return nil, fmt.Errorf("the certificate does not parse: %w", err)
	}
	cert, ok := key.(*ssh.Certificate)
	if !ok {
		return nil, errors.New("the certificate is a plain key, not a certificate")
	}
	if cert.CertType != ssh.UserCert {
		return nil, errors.New("the certificate is not a user certificate")
	}
	if !bytes.Equal(cert.Key.Marshal(), pub.Marshal()) {
		return nil, errors.New("the certificate is for another key")
	}
	if len(cert.ValidPrincipals) != 0 && !slices.Contains(cert.ValidPrincipals, id) {
		return nil, fmt.Errorf("the certificate is not for %s", id)
	}
	return cert, nil
}

// WriteCert checks line as ParseCert does and stores it at path, by rename.
func WriteCert(path string, line []byte, pub ssh.PublicKey, id string) (*ssh.Certificate, error) {
	cert, err := ParseCert(line, pub, id)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	line = bytes.TrimSpace(line)
	return cert, writeFile(path, append(line, '\n'))
}

// SetKnownHost makes hostKey (an authorized-key line, ssh-ed25519 AAAA…)
// the one line of known_hosts for alias, by rename, keeping every other
// line.
func SetKnownHost(dir, alias, hostKey string) error {
	key, _, _, _, err := ssh.ParseAuthorizedKey([]byte(hostKey))
	if err != nil {
		return fmt.Errorf("the relay's host key does not parse: %w", err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(dir, "known_hosts")
	var out bytes.Buffer
	if data, err := os.ReadFile(path); err == nil {
		sc := bufio.NewScanner(bytes.NewReader(data))
		for sc.Scan() {
			if first, _, _ := strings.Cut(sc.Text(), " "); first == alias || strings.TrimSpace(sc.Text()) == "" {
				continue
			}
			out.WriteString(sc.Text() + "\n")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	out.WriteString(alias + " " + strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))) + "\n")
	return writeFile(path, out.Bytes())
}

// writeFile replaces path with data, 0600, by rename.
func writeFile(path string, data []byte) error {
	tmp, err := temp(path, data)
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// temp writes data to a new 0600 file beside path and answers its name.
func temp(path string, data []byte) (string, error) {
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return "", err
	}
	name := f.Name()
	_, err = f.Write(data)
	if err == nil {
		err = f.Chmod(0o600)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}

// HasKnownHost reports a known_hosts line for alias.
func HasKnownHost(dir, alias string) bool {
	data, err := os.ReadFile(filepath.Join(dir, "known_hosts"))
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(data), "\n") {
		if first, _, _ := strings.Cut(line, " "); first == alias {
			return true
		}
	}
	return false
}
