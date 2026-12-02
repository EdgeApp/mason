package masonengine

// cluster.go: PUT /v1/hub/cluster, on the admin socket only. masond pushes
// what the cluster's master sent it (src/node/mesh.ts): this node's mesh
// name, the cluster CA, its mesh certificate and key (PEM), the other
// members and the revoked serials. The body is decoded here and applied by
// the mesh (hub.Mesh.SetCluster), which checks the rest; `{}` clears the
// cluster.

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
)

// ClusterBody is PUT /v1/hub/cluster's body.
type ClusterBody struct {
	// Name is this node's mesh name: the engine's --name.
	Name string `json:"name"`
	// CA, Certificate and Key are PEM: the cluster CA, this node's mesh
	// certificate and its private key.
	CA          string `json:"ca"`
	Certificate string `json:"certificate"`
	Key         string `json:"key"`
	// Peers are the other members; Revoked the revoked serials.
	Peers   []hub.ClusterPeer `json:"peers"`
	Revoked []string          `json:"revoked"`
}

// empty reports whether the body clears the cluster.
func (b ClusterBody) empty() bool {
	return b.Name == "" && b.CA == "" && b.Certificate == "" && b.Key == "" && len(b.Peers) == 0 && len(b.Revoked) == 0
}

// ClusterResult answers PUT /v1/hub/cluster: the cluster as applied.
type ClusterResult struct {
	daemon.Envelope
	Cluster *daemon.HubCluster `json:"cluster,omitempty"`
}

// ClusterHandler serves PUT /v1/hub/cluster for the engine named name.
func ClusterHandler(mesh *hub.Mesh, name string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			daemon.WriteError(w, daemon.WrapErr(daemon.CodeUsage, err))
			return
		}
		cfg, e := DecodeCluster(data, name)
		if e == nil {
			e = mesh.SetCluster(cfg)
		}
		if e != nil {
			daemon.WriteError(w, e)
			return
		}
		daemon.WriteJSON(w, http.StatusOK, ClusterResult{Envelope: daemon.Envelope{OK: true}, Cluster: mesh.Status(r.Context()).Cluster})
	})
}

// DecodeCluster reads a PUT /v1/hub/cluster body for the engine named
// name. `{}` (or an empty body) is the zero config, which clears the
// cluster.
func DecodeCluster(data []byte, name string) (hub.ClusterConfig, *daemon.Error) {
	usage := func(format string, args ...any) (hub.ClusterConfig, *daemon.Error) {
		return hub.ClusterConfig{}, daemon.Errorf(daemon.CodeUsage, format, args...)
	}
	var b ClusterBody
	if strings.TrimSpace(string(data)) != "" {
		dec := json.NewDecoder(strings.NewReader(string(data)))
		if err := dec.Decode(&b); err != nil {
			return usage("invalid JSON body: %v", err)
		}
	}
	if b.empty() {
		return hub.ClusterConfig{}, nil
	}
	if b.Name != name {
		return usage("the cluster is for node %q; this engine is %q", b.Name, name)
	}
	if b.CA == "" || b.Certificate == "" || b.Key == "" {
		return usage("a cluster needs ca, certificate and key")
	}
	block, _ := pem.Decode([]byte(b.CA))
	if block == nil || block.Type != "CERTIFICATE" {
		return usage("ca: not a PEM certificate")
	}
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return usage("ca: %v", err)
	}
	pair, err := tls.X509KeyPair([]byte(b.Certificate), []byte(b.Key))
	if err != nil {
		if strings.Contains(err.Error(), "does not match") {
			return usage("the key does not match the mesh certificate")
		}
		return usage("certificate and key: %v", err)
	}
	// tls.X509KeyPair parses the leaf (Go 1.23 on): SetCluster reads it.
	return hub.ClusterConfig{CA: ca, Certificate: pair, Peers: b.Peers, Revoked: b.Revoked}, nil
}
