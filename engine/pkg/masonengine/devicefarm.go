package masonengine

// devicefarm.go: the master's Device Farm, on the admin socket only. The
// master's masond pushes its active AWS account's credentials, that
// account's Device Farm limits and the budget state (src/master/cloud/
// deviceFarm.ts) to its own engine:
//
//	PUT    /v1/cloud/devicefarm         credentials, limits, budget
//	GET    /v1/cloud/devicefarm         the state, never the secret
//	DELETE /v1/cloud/devicefarm         release every cloud device, forget
//	PUT    /v1/cloud/devicefarm/budget  the budget gate alone
//
// The engine builds its Device Farm provider from the last push, lazily, on
// the first cloud request, and tells its cluster mesh's peers it has one, so
// a cloud lease made at any node reaches it. Nothing else carries the
// credentials: no file, flag or environment variable, and no other node.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/devicefarm"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
)

// deviceFarmProvider is the provider's name, in the routes and the mesh.
const deviceFarmProvider = "devicefarm"

// DefaultDeviceFarmProject is the project a push that names none uses.
const DefaultDeviceFarmProject = "mason"

// DeviceFarmUnconfigured answers a cloud request on an engine its master
// has not pushed Device Farm to.
const DeviceFarmUnconfigured = "Device Farm is not set up on this node: the master pushes its credentials"

// CredentialsRemoved is the release reason of the cloud devices a DELETE
// /v1/cloud/devicefarm ends.
const CredentialsRemoved = daemon.ReleaseCredentialsRemoved

// The limits a push may set. They are the master's DEVICE_FARM_BOUNDS
// (src/shared/api/settings.ts: maxDevices, idleReleaseMinutes × 60,
// sessionMinutes), which src/shared/api/api.test.ts checks against
// these lines: change both together.
const (
	maxDeviceFarmDevices                 = 20
	minIdleReleaseSec, maxIdleReleaseSec = 60, 9000
	minSessionMinutes, maxSessionMinutes = 5, 150
)

// DeviceFarmBody is PUT /v1/cloud/devicefarm's body.
type DeviceFarmBody struct {
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
	SessionToken    string `json:"sessionToken,omitempty"`
	// Account is the master's id of the AWS account (not a secret): the
	// cap's sentence names its setting, and the sessions it launches carry
	// it in their events, so the master bills them to it.
	Account string `json:"account"`
	// Project is a Device Farm project name or ARN ("" is "mason").
	Project string `json:"project,omitempty"`
	// MaxDevices caps the cloud devices held (0–20), IdleReleaseSec is a
	// lease's default and longest idle release (60–9000), SessionMinutes
	// the longest session (5–150).
	MaxDevices     int `json:"maxDevices"`
	IdleReleaseSec int `json:"idleReleaseSec"`
	SessionMinutes int `json:"sessionMinutes"`
	// Budget is the budget gate; absent is open.
	Budget *daemon.CloudBudget `json:"budget,omitempty"`
}

// DeviceFarmView answers GET, PUT and DELETE /v1/cloud/devicefarm. It never
// holds the secret.
type DeviceFarmView struct {
	daemon.Envelope
	Configured bool   `json:"configured"`
	Account    string `json:"account,omitempty"`
	// AccessKeyID is the key id's last four characters, after "…".
	AccessKeyID    string             `json:"accessKeyId,omitempty"`
	Project        string             `json:"project,omitempty"`
	MaxDevices     int                `json:"maxDevices"`
	IdleReleaseSec int                `json:"idleReleaseSec,omitempty"`
	SessionMinutes int                `json:"sessionMinutes,omitempty"`
	Budget         daemon.CloudBudget `json:"budget"`
	// Held is how many Device Farm devices the engine holds.
	Held int `json:"held"`
	// Released, on DELETE, is how many it released.
	Released int `json:"released,omitempty"`
}

// newDeviceFarmProvider makes the provider from a push's options (a seam
// for tests, which build an in-process one).
var newDeviceFarmProvider = func(o devicefarm.Options) (cloudprov.RemoteProvider, error) {
	p, err := devicefarm.NewProvider(context.Background(), o)
	if err != nil {
		return nil, err
	}
	return p, nil
}

// deviceFarm serves the routes for one engine.
type deviceFarm struct {
	mesh *hub.Mesh
	// masonVersion is the node's, which a route it lacks is refused with.
	masonVersion string
	// srv is set once the daemon exists (newServer).
	srv *daemon.Server

	mu  sync.Mutex
	cur *DeviceFarmBody
}

func newDeviceFarm(mesh *hub.Mesh, masonVersion string) *deviceFarm {
	return &deviceFarm{mesh: mesh, masonVersion: masonVersion}
}

func (d *deviceFarm) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/v1/cloud/devicefarm":
		switch r.Method {
		case http.MethodPut:
			d.put(w, r)
			return
		case http.MethodGet:
			daemon.WriteJSON(w, http.StatusOK, d.view())
			return
		case http.MethodDelete:
			d.remove(w)
			return
		}
	case "/v1/cloud/devicefarm/budget":
		if r.Method == http.MethodPut {
			d.putBudget(w, r)
			return
		}
	}
	daemon.WriteError(w, daemon.MissingCall(r, d.masonVersion, daemon.NoRouteMessage(r.Method, r.URL.Path)))
}

// decode reads a JSON body of at most 64 KB into v.
func decode(r *http.Request, v any) *daemon.Error {
	data, err := io.ReadAll(io.LimitReader(r.Body, 64<<10))
	if err != nil {
		return daemon.WrapErr(daemon.CodeUsage, err)
	}
	if err := json.Unmarshal(data, v); err != nil {
		return daemon.Errorf(daemon.CodeUsage, "invalid JSON body: %v", err)
	}
	return nil
}

// DecodeDeviceFarm reads and checks a PUT /v1/cloud/devicefarm body. Each
// refusal is USAGE naming its field.
func DecodeDeviceFarm(r *http.Request) (DeviceFarmBody, *daemon.Error) {
	var b DeviceFarmBody
	if e := decode(r, &b); e != nil {
		return b, e
	}
	field := func(name, format string, args ...any) (DeviceFarmBody, *daemon.Error) {
		return b, daemon.Errorf(daemon.CodeUsage, format, args...).WithDetails("field", name)
	}
	b.AccessKeyID, b.Account, b.Project = strings.TrimSpace(b.AccessKeyID), strings.TrimSpace(b.Account), strings.TrimSpace(b.Project)
	switch {
	case b.AccessKeyID == "":
		return field("accessKeyId", "accessKeyId is required")
	case b.SecretAccessKey == "":
		return field("secretAccessKey", "secretAccessKey is required")
	case b.Account == "":
		return field("account", "account is required: the id of the master's AWS account")
	case b.MaxDevices < 0 || b.MaxDevices > maxDeviceFarmDevices:
		return field("maxDevices", "maxDevices %d is outside 0–%d", b.MaxDevices, maxDeviceFarmDevices)
	case b.IdleReleaseSec < minIdleReleaseSec || b.IdleReleaseSec > maxIdleReleaseSec:
		return field("idleReleaseSec", "idleReleaseSec %d is outside %d–%d", b.IdleReleaseSec, minIdleReleaseSec, maxIdleReleaseSec)
	case b.SessionMinutes < minSessionMinutes || b.SessionMinutes > maxSessionMinutes:
		return field("sessionMinutes", "sessionMinutes %d is outside %d–%d", b.SessionMinutes, minSessionMinutes, maxSessionMinutes)
	}
	if b.Budget == nil {
		b.Budget = &daemon.CloudBudget{Open: true}
	}
	if e := checkBudget(*b.Budget); e != nil {
		return b, e
	}
	if b.Project == "" {
		b.Project = DefaultDeviceFarmProject
	}
	return b, nil
}

// checkBudget refuses a closed gate without its sentence.
func checkBudget(b daemon.CloudBudget) *daemon.Error {
	if !b.Open && strings.TrimSpace(b.Reason) == "" {
		return daemon.Errorf(daemon.CodeUsage, "a closed budget needs its reason").WithDetails("field", "budget.reason")
	}
	return nil
}

// sameProvider reports whether two pushes build the same provider: the
// same credentials, project and session length.
func sameProvider(a, b *DeviceFarmBody) bool {
	return a != nil && b != nil && a.AccessKeyID == b.AccessKeyID && a.SecretAccessKey == b.SecretAccessKey &&
		a.SessionToken == b.SessionToken && a.Project == b.Project && a.SessionMinutes == b.SessionMinutes
}

// CapSetting is the Mason setting the cap of account's pushes comes from.
func CapSetting(account string) string {
	return "cloud.deviceFarm.limits." + account + ".maxDevices"
}

func (d *deviceFarm) put(w http.ResponseWriter, r *http.Request) {
	b, e := DecodeDeviceFarm(r)
	if e != nil {
		daemon.WriteError(w, e)
		return
	}
	d.mu.Lock()
	rebuild := !sameProvider(d.cur, &b)
	limit := time.Duration(b.SessionMinutes) * time.Minute
	opts := devicefarm.Options{
		Static:       &devicefarm.StaticCredentials{AccessKeyID: b.AccessKeyID, SecretAccessKey: b.SecretAccessKey, SessionToken: b.SessionToken},
		Project:      b.Project,
		SessionLimit: limit,
	}
	build := newDeviceFarmProvider
	// A push with new credentials, project or session length drops the
	// built provider: new launches use the new one, while a held device
	// keeps the one that launched it until it is released.
	d.srv.SetCloud(daemon.CloudConfig{
		Providers:    map[string]func() (cloudprov.RemoteProvider, error){deviceFarmProvider: func() (cloudprov.RemoteProvider, error) { return build(opts) }},
		Rebuild:      rebuild,
		MaxDevices:   b.MaxDevices,
		IdleRelease:  time.Duration(b.IdleReleaseSec) * time.Second,
		SessionLimit: limit,
		CapSetting:   CapSetting(b.Account),
		Budget:       *b.Budget,
		Account:      b.Account,
	})
	d.cur = &b
	d.mu.Unlock()
	d.mesh.SetCloud([]string{deviceFarmProvider})
	daemon.WriteJSON(w, http.StatusOK, d.view())
}

func (d *deviceFarm) putBudget(w http.ResponseWriter, r *http.Request) {
	var b daemon.CloudBudget
	if e := decode(r, &b); e != nil {
		daemon.WriteError(w, e)
		return
	}
	if e := checkBudget(b); e != nil {
		daemon.WriteError(w, e)
		return
	}
	d.srv.SetCloudBudget(b)
	daemon.WriteJSON(w, http.StatusOK, d.view())
}

// remove forgets the credentials, so no new launch can use them, then
// releases every held cloud device (their leases end with reason
// credentials-removed) and stops announcing Device Farm to the mesh.
func (d *deviceFarm) remove(w http.ResponseWriter) {
	d.mu.Lock()
	d.srv.SetCloud(daemon.CloudConfig{Budget: daemon.CloudBudget{Open: true}})
	d.cur = nil
	d.mu.Unlock()
	d.mesh.SetCloud(nil)
	n := d.srv.ReleaseAllCloud(CredentialsRemoved)
	v := d.view()
	v.Released = n
	daemon.WriteJSON(w, http.StatusOK, v)
}

// view is the state GET answers: the last push without its secret.
func (d *deviceFarm) view() DeviceFarmView {
	d.mu.Lock()
	defer d.mu.Unlock()
	v := DeviceFarmView{Envelope: daemon.Envelope{OK: true}, Budget: d.srv.CloudBudgetGate(), Held: d.srv.CloudHeld(deviceFarmProvider)}
	if b := d.cur; b != nil {
		v.Configured, v.Account, v.AccessKeyID, v.Project = true, b.Account, lastFour(b.AccessKeyID), b.Project
		v.MaxDevices, v.IdleReleaseSec, v.SessionMinutes = b.MaxDevices, b.IdleReleaseSec, b.SessionMinutes
	}
	return v
}

// lastFour is a key id as it is shown: "…" and its last four characters.
func lastFour(id string) string {
	if len(id) > 4 {
		id = id[len(id)-4:]
	}
	return "…" + id
}
