package sshstore

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestDirTagAliasNames(t *testing.T) {
	if got := Dir("/home/a b"); got != "/home/a b/.mason/ssh" {
		t.Errorf("Dir = %q", got)
	}
	// sha256("test-key") = 62af8704764faf8ea82fc61ce9c4c3908b6cb97d463a634e9e587d7c885db0ef
	if got := KeyTag("test-key"); got != "62af8704764faf8e" {
		t.Errorf("KeyTag = %q", got)
	}
	if KeyTag("a") == KeyTag("b") || len(KeyTag("x")) != 16 {
		t.Error("tags collide or are not 16 digits")
	}
	if got := Alias("scratch"); got != "mason-relay-scratch" {
		t.Errorf("Alias = %q", got)
	}
	for origin, want := range map[string]string{
		"https://127.0.0.1:19401":   "url-127.0.0.1-19401",
		"https://mason.example":     "url-mason.example-443",
		"http://mason.example":      "url-mason.example-80",
		"https://[::1]:9300":        "url-1-9300",
		"https://[fe80::1%25en0]:1": "url-fe80-1-en0-1",
		"not a url":                 "url-not-a-url",
	} {
		if got := URLName(origin); got != want {
			t.Errorf("URLName(%q) = %q, want %q", origin, got, want)
		}
	}
	if got := CertPath("/d", "t", "k", "tm-1"); got != "/d/certs/t/k/tm-1-cert.pub" {
		t.Errorf("CertPath = %q", got)
	}
}

func TestKeyMadeOnce(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "a b", ".mason", "ssh")
	pub, err := Key(dir)
	if err != nil {
		t.Fatal(err)
	}
	if pub.Type() != ssh.KeyAlgoED25519 {
		t.Errorf("type %s", pub.Type())
	}
	priv := filepath.Join(dir, KeyFile)
	for _, p := range []string{priv, priv + ".pub"} {
		fi, err := os.Stat(p)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", p, fi, err)
		}
	}
	data, _ := os.ReadFile(priv)
	if !strings.HasPrefix(string(data), "-----BEGIN OPENSSH PRIVATE KEY-----") {
		t.Errorf("not OpenSSH's format: %s", data)
	}
	line, _ := os.ReadFile(priv + ".pub")
	if !bytes.Equal(line, ssh.MarshalAuthorizedKey(pub)) {
		t.Errorf(".pub %q", line)
	}
	if fi, _ := os.Stat(dir); fi.Mode().Perm() != 0o700 {
		t.Errorf("dir mode %v", fi.Mode())
	}
	// Made once: the same key again; a lost .pub is written back.
	if err := os.Remove(priv + ".pub"); err != nil {
		t.Fatal(err)
	}
	again, err := Key(dir)
	if err != nil || !bytes.Equal(again.Marshal(), pub.Marshal()) {
		t.Fatalf("again: %v", err)
	}
	if data2, _ := os.ReadFile(priv); !bytes.Equal(data, data2) {
		t.Error("the key was replaced")
	}
	if line2, _ := os.ReadFile(priv + ".pub"); !bytes.Equal(line, line2) {
		t.Errorf(".pub not restored: %q", line2)
	}
}

func TestKeyErrors(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, KeyFile), []byte("junk"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Key(dir); err == nil || !strings.Contains(err.Error(), KeyFile) {
		t.Errorf("junk key: %v", err)
	}
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Key(filepath.Join(file, "ssh")); err == nil {
		t.Error("a dir under a file")
	}
	// The key is a directory: unreadable.
	dir = t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, KeyFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := Key(dir); err == nil {
		t.Error("a key that is a directory")
	}
	// The .pub cannot be written.
	dir = t.TempDir()
	if _, err := Key(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, KeyFile+".pub")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, KeyFile+".pub"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, KeyFile+".pub", "x"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Key(dir); err == nil {
		t.Error("a .pub that is a directory")
	}
}

func TestMakeKeyKeepsOne(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, KeyFile)
	first, err := makeKey(path)
	if err != nil {
		t.Fatal(err)
	}
	// Another process made one meanwhile: its key is the one answered.
	second, err := makeKey(path)
	if err != nil || !bytes.Equal(first, second) {
		t.Errorf("second: %v", err)
	}
	if _, err := makeKey(filepath.Join(dir, "none", KeyFile)); err == nil {
		t.Error("a missing directory")
	}
}

// authority signs user certificates for tests.
type authority struct {
	ca ssh.Signer
}

func newAuthority(t *testing.T) *authority {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	return &authority{ca: s}
}

func (a *authority) sign(t *testing.T, pub ssh.PublicKey, kind uint32, principals []string, before time.Time) []byte {
	t.Helper()
	c := &ssh.Certificate{Key: pub, Serial: 1, CertType: kind, KeyId: "key:k1/tm-1", ValidPrincipals: principals,
		ValidAfter: uint64(time.Now().Add(-time.Minute).Unix()), ValidBefore: uint64(before.Unix())}
	if before.IsZero() {
		c.ValidBefore = ssh.CertTimeInfinity
	}
	if err := c.SignCert(rand.Reader, a.ca); err != nil {
		t.Fatal(err)
	}
	return ssh.MarshalAuthorizedKey(c)
}

func TestCertificates(t *testing.T) {
	a := newAuthority(t)
	dir := t.TempDir()
	pub, err := Key(dir)
	if err != nil {
		t.Fatal(err)
	}
	other, err := Key(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	day := time.Now().Add(24 * time.Hour)
	path := CertPath(dir, "t", KeyTag("k"), "tm-1")
	if Cert(path, pub, "tm-1", time.Now()) != nil {
		t.Error("a certificate before any was written")
	}
	line := a.sign(t, pub, ssh.UserCert, []string{"tm-1"}, day)
	cert, err := WriteCert(path, append(line, ' ', '\n'), pub, "tm-1")
	if err != nil || cert.KeyId != "key:k1/tm-1" {
		t.Fatalf("WriteCert: %v", err)
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("mode %v %v", fi, err)
	}
	if data, _ := os.ReadFile(path); !bytes.Equal(data, line) {
		t.Errorf("stored %q", data)
	}
	if Cert(path, pub, "tm-1", time.Now()) == nil {
		t.Error("a fresh certificate is not reused")
	}
	// Less than an hour left: renewed.
	if Cert(path, pub, "tm-1", day.Add(-59*time.Minute)) != nil {
		t.Error("59 minutes left is reused")
	}
	if Cert(path, pub, "tm-1", day.Add(-61*time.Minute)) == nil {
		t.Error("61 minutes left is not reused")
	}
	if Cert(path, other, "tm-1", time.Now()) != nil || Cert(path, pub, "tm-2", time.Now()) != nil {
		t.Error("another key's or machine's certificate is reused")
	}
	forever := a.sign(t, pub, ssh.UserCert, nil, time.Time{})
	if c, err := ParseCert(forever, pub, "tm-9"); err != nil || !Fresh(c, time.Now().Add(1000*time.Hour)) {
		t.Errorf("no principals, forever: %v", err)
	}
	plain := ssh.MarshalAuthorizedKey(pub)
	for name, c := range map[string]struct {
		line []byte
		want string
	}{
		"garbage":     {[]byte("junk"), "does not parse"},
		"plain key":   {plain, "plain key"},
		"host cert":   {a.sign(t, pub, ssh.HostCert, []string{"tm-1"}, day), "not a user certificate"},
		"another key": {a.sign(t, other, ssh.UserCert, []string{"tm-1"}, day), "another key"},
		"another id":  {a.sign(t, pub, ssh.UserCert, []string{"tm-2"}, day), "not for tm-1"},
	} {
		if _, err := WriteCert(filepath.Join(dir, "x"), c.line, pub, "tm-1"); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteCert(filepath.Join(file, "c", "x"), line, pub, "tm-1"); err == nil {
		t.Error("written under a file")
	}
	if err := os.WriteFile(filepath.Join(dir, "bad"), []byte("junk"), 0o600); err != nil {
		t.Fatal(err)
	}
	if Cert(filepath.Join(dir, "bad"), pub, "tm-1", time.Now()) != nil {
		t.Error("junk is a certificate")
	}
}

func TestKnownHosts(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "ssh")
	k1, k2 := newAuthority(t).ca.PublicKey(), newAuthority(t).ca.PublicKey()
	line := func(k ssh.PublicKey) string { return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(k))) }
	if HasKnownHost(dir, "mason-relay-a") {
		t.Error("known before any")
	}
	if err := SetKnownHost(dir, "mason-relay-a", line(k1)+" a comment"); err != nil {
		t.Fatal(err)
	}
	if err := SetKnownHost(dir, "mason-relay-b", line(k2)); err != nil {
		t.Fatal(err)
	}
	// Each trade replaces the alias's line and keeps the others.
	if err := SetKnownHost(dir, "mason-relay-a", line(k2)); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(dir, "known_hosts"))
	want := "mason-relay-b " + line(k2) + "\nmason-relay-a " + line(k2) + "\n"
	if string(data) != want {
		t.Errorf("known_hosts:\n%s\nwant\n%s", data, want)
	}
	if !HasKnownHost(dir, "mason-relay-a") || HasKnownHost(dir, "mason-relay") {
		t.Error("HasKnownHost")
	}
	if err := SetKnownHost(dir, "x", "junk"); err == nil || !strings.Contains(err.Error(), "host key does not parse") {
		t.Errorf("junk: %v", err)
	}
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SetKnownHost(filepath.Join(file, "ssh"), "x", line(k1)); err == nil {
		t.Error("under a file")
	}
	// known_hosts is a directory: unreadable.
	bad := t.TempDir()
	if err := os.Mkdir(filepath.Join(bad, "known_hosts"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SetKnownHost(bad, "x", line(k1)); err == nil {
		t.Error("known_hosts is a directory")
	}
}

func TestWriteFileErrors(t *testing.T) {
	dir := t.TempDir()
	// The target is a non-empty directory: the rename fails and the
	// temporary file goes.
	target := filepath.Join(dir, "t")
	if err := os.MkdirAll(filepath.Join(target, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFile(target, []byte("x")); err == nil {
		t.Error("renamed over a directory")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Errorf("left %v", entries)
	}
}
