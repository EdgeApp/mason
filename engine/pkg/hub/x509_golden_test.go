package hub

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// goldenCert reads a PEM certificate src/node/x509.ts made
// (scripts/record-mesh-golden.ts).
func goldenCert(t *testing.T, name string) *x509.Certificate {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		t.Fatalf("%s holds no certificate", name)
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return cert
}

// TestMeshGolden_X509 checks that Go accepts the mesh certificates Mason's
// master makes in TypeScript: the CA, a leaf that verifies against it for
// both usages and names its node in the URI SAN, a serial with a leading
// zero nibble whose canonical text both languages agree on, and the
// revocation of that serial refusing the leaf.
func TestMeshGolden_X509(t *testing.T) {
	ca := goldenCert(t, "mesh-ca.pem")
	leaf := goldenCert(t, "mesh-leaf.pem")
	if !ca.IsCA || !ca.BasicConstraintsValid || ca.MaxPathLen != 0 || !ca.MaxPathLenZero ||
		ca.KeyUsage != x509.KeyUsageCertSign|x509.KeyUsageCRLSign || len(ca.SubjectKeyId) == 0 {
		t.Fatalf("the CA: IsCA %v, path length %d (zero %v), key usage %v, key id %x", ca.IsCA, ca.MaxPathLen, ca.MaxPathLenZero, ca.KeyUsage, ca.SubjectKeyId)
	}
	if err := ca.CheckSignatureFrom(ca); err != nil {
		t.Fatalf("the CA's own signature: %v", err)
	}
	if !strings.HasPrefix(CAFingerprint(ca), "sha256:") || len(CAFingerprint(ca)) != len("sha256:")+64 {
		t.Fatalf("CAFingerprint %q", CAFingerprint(ca))
	}
	if leaf.IsCA || leaf.KeyUsage != x509.KeyUsageDigitalSignature || leaf.Subject.CommonName != "golden-node" {
		t.Fatalf("the leaf: IsCA %v, key usage %v, subject %q", leaf.IsCA, leaf.KeyUsage, leaf.Subject.CommonName)
	}
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	for _, usage := range []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: pool, KeyUsages: []x509.ExtKeyUsage{usage}}); err != nil {
			t.Fatalf("the leaf for usage %v: %v", usage, err)
		}
	}
	if name := MeshName(leaf); name != "golden-node" {
		t.Fatalf("MeshName %q", name)
	}
	want, err := os.ReadFile(filepath.Join("testdata", "mesh-leaf-serial.txt"))
	if err != nil {
		t.Fatal(err)
	}
	serial := strings.TrimSpace(string(want))
	if got := SerialText(leaf); got != serial || len(leaf.SerialNumber.Bytes()) != 16 || leaf.SerialNumber.Bytes()[0] >= 0x10 {
		t.Fatalf("SerialText %q (bytes %x), serialText %q", got, leaf.SerialNumber.Bytes(), serial)
	}

	// A peer whose certificate is the leaf, listed, then revoked by the
	// serial text TypeScript wrote.
	m := New(Config{Cluster: true, Name: "golden-peer", MasonVersion: "1.2.2", MeshListen: "127.0.0.1:0"})
	state := func(revoked ...string) *clusterState {
		st := &clusterState{ca: ca, pool: pool, fingerprint: CAFingerprint(ca), peers: map[string]ClusterPeer{"golden-node": {Name: "golden-node"}},
			revoked: map[string]bool{}}
		for _, s := range revoked {
			st.revoked[canonicalSerial(s)] = true
		}
		return st
	}
	cs := tls.ConnectionState{PeerCertificates: []*x509.Certificate{leaf}}
	m.mu.Lock()
	m.cl = state()
	m.mu.Unlock()
	if _, err := m.verifyPeer(cs, "golden-node", false); err != nil {
		t.Fatalf("the listed leaf: %v", err)
	}
	m.mu.Lock()
	m.cl = state(serial)
	m.mu.Unlock()
	if _, err := m.verifyPeer(cs, "golden-node", false); err == nil || !strings.Contains(err.Error(), "certificate revoked: serial "+serial) {
		t.Fatalf("the revoked leaf: %v", err)
	}
}
