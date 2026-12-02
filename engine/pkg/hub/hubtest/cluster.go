package hubtest

// cluster.go: a test cluster CA and the mesh certificates it issues, as
// Mason's master makes them (ECDSA P-256; a leaf names its node in the URI
// SAN mason-mesh:<name>, for serverAuth and clientAuth).

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/url"
	"time"
)

// TB is the part of testing.TB the helpers use (hubtest links into the
// wanproxy command, so it does not import testing).
type TB interface {
	Helper()
	Fatal(args ...any)
}

// ClusterCA is a test cluster CA.
type ClusterCA struct {
	Cert *x509.Certificate
	Key  *ecdsa.PrivateKey
	// PEM is the CA certificate.
	PEM []byte
}

// MeshLeaf is an issued mesh certificate and its key.
type MeshLeaf struct {
	// TLS is the certificate and key, with Leaf set.
	TLS tls.Certificate
	// CertPEM and KeyPEM are both, PEM encoded.
	CertPEM, KeyPEM []byte
	// Serial is the canonical serial text.
	Serial string
	Key    *ecdsa.PrivateKey
}

// LeafOptions shape a leaf: zero values give a one-hour certificate for
// both usages, valid from a minute ago, with a new key.
type LeafOptions struct {
	NotBefore, NotAfter time.Time
	Usages              []x509.ExtKeyUsage
	Key                 *ecdsa.PrivateKey
	// URI overrides the URI SAN (nil keeps mason-mesh:<name>; an empty
	// URL leaves it out).
	URI *url.URL
}

// NewClusterCA makes a CA.
func NewClusterCA(t TB) *ClusterCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial(t), Subject: pkix.Name{CommonName: "Mason mesh CA test"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, MaxPathLen: 0, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &ClusterCA{Cert: cert, Key: key, PEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})}
}

func serial(t TB) *big.Int {
	t.Helper()
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	b[0] &= 0x7f
	return new(big.Int).SetBytes(b)
}

// Issue makes a mesh certificate for name.
func (ca *ClusterCA) Issue(t TB, name string, o LeafOptions) MeshLeaf {
	t.Helper()
	key := o.Key
	if key == nil {
		var err error
		if key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
			t.Fatal(err)
		}
	}
	if o.NotBefore.IsZero() {
		o.NotBefore = time.Now().Add(-time.Minute)
	}
	if o.NotAfter.IsZero() {
		o.NotAfter = time.Now().Add(time.Hour)
	}
	if o.Usages == nil {
		o.Usages = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth}
	}
	tmpl := &x509.Certificate{
		SerialNumber: serial(t), Subject: pkix.Name{CommonName: name},
		NotBefore: o.NotBefore, NotAfter: o.NotAfter, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: o.Usages,
	}
	switch {
	case o.URI == nil:
		tmpl.URIs = []*url.URL{{Scheme: "mason-mesh", Opaque: name}}
	case o.URI.String() != "":
		tmpl.URIs = []*url.URL{o.URI}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.Cert, &key.PublicKey, ca.Key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	kder, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return MeshLeaf{
		TLS:     tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf},
		CertPEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		KeyPEM:  pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kder}),
		Serial:  leaf.SerialNumber.Text(16), Key: key,
	}
}
