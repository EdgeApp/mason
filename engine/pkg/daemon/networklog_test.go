package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// netDriver is a mock device whose log holds one entry with credentials.
type netDriver struct{ *mock.Driver }

const (
	netCookie = "sid=cookie-secret"
	netToken  = "token-secret"
	netBody   = "body-secret"
)

func (netDriver) GetNetworkLog(*flow.GetNetworkLogStep, int) *core.CommandResult {
	return &core.CommandResult{Success: true, Message: "Read 1 network log entries", Data: &core.NetworkLogResult{NextSeq: 2, Entries: []json.RawMessage{
		json.RawMessage(`{"seq":1,"url":"https://example.test/?token=` + netToken + `","headers":{"Cookie":"` + netCookie + `"},"body":"` + netBody + `"}`)}}}
}

func (netDriver) ClearNetworkLog(*flow.ClearNetworkLogStep) *core.CommandResult {
	return &core.CommandResult{Success: true, Data: &core.NetworkLogPosition{NextSeq: 2}}
}

func (netDriver) WaitForResponse(*flow.WaitForResponseStep, int) *core.CommandResult {
	return &core.CommandResult{Success: true, Message: "Response matched", Data: &core.NetworkResponseResult{
		Request: json.RawMessage(`{"seq":1,"url":"https://example.test/?token=` + netToken + `","headers":{"Cookie":"` + netCookie + `"},"postData":"` + netBody + `"}`)}}
}

func (netDriver) WaitForNetworkIdle(*flow.WaitForNetworkIdleStep) *core.CommandResult {
	return &core.CommandResult{Success: true, Data: &core.NetworkIdleResult{NextSeq: 2}}
}

func (netDriver) KeepsNetworkBodies() bool { return true }

func (netDriver) HoldNetwork(*flow.HoldNetworkStep) *core.CommandResult {
	return &core.CommandResult{Success: true}
}

func (netDriver) WaitForHeldRequest(*flow.WaitForHeldRequestStep, int) *core.CommandResult {
	body := netBody
	return &core.CommandResult{Success: true, Message: "Held", Data: &core.HeldRequest{
		URL: "https://example.test/?token=" + netToken, Method: "POST", Headers: map[string]string{"Cookie": netCookie}, PostData: &body}}
}

func (netDriver) EndHolds() {}

func (netDriver) ReleaseNetwork(*flow.ReleaseNetworkStep) *core.CommandResult {
	return &core.CommandResult{Success: true, Data: &core.NetworkReleaseResult{Released: 1}}
}

// S9: an entry's credentials are in the answer, and in no audit record and
// no log line.
func TestNetworkLogStaysWithTheCaller(t *testing.T) {
	sink := &captureSink{}
	env := newAuditEnv(t, sink)
	newDriver := env.s.deps.NewDriver
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		_, info, cleanup, err := newDriver(ctx, id, cfg)
		return netDriver{mock.New(mock.Config{Platform: "mock", DeviceID: id})}, info, cleanup, err
	}
	var logged bytes.Buffer
	prev := log.Writer()
	log.SetOutput(&logged)
	defer log.SetOutput(prev)
	env.attach("mock-1")
	for step, args := range map[string]map[string]any{
		"getNetworkLog":      {"output": "LOG"},
		"waitForResponse":    {"url": "*", "output": "RES"},
		"waitForHeldRequest": {"name": "save", "output": "REQ"},
	} {
		a := env.fdo(http.MethodPost, "/v1/devices/mock-1/commands/"+step, args)
		for _, secret := range []string{netCookie, netToken, netBody} {
			if a.status != http.StatusOK || !strings.Contains(string(a.body), secret) {
				t.Fatalf("%s's answer lacks %s: %d %s", step, secret, a.status, a.body)
			}
		}
	}
	for step, args := range map[string]map[string]any{
		"holdNetwork":    {"name": "save", "url": "*/save", "count": 1},
		"releaseNetwork": {"name": "save", "action": "fulfill", "response": map[string]any{"status": 503}},
	} {
		if a := env.fdo(http.MethodPost, "/v1/devices/mock-1/commands/"+step, args); a.status != http.StatusOK {
			t.Fatalf("%s: %d %s", step, a.status, a.body)
		}
	}
	recs, _ := json.Marshal(sink.all())
	if !strings.Contains(string(recs), "getNetworkLog") {
		t.Fatalf("no audit record of the step: %s", recs)
	}
	for _, secret := range []string{"cookie-secret", netToken, netBody} {
		if strings.Contains(string(recs), secret) || strings.Contains(logged.String(), secret) {
			t.Errorf("%s left the answer", secret)
		}
	}
}

// S8: the attach route answers which option was refused.
func TestAttachKeepsTheFactorysDetails(t *testing.T) {
	env := newAuditEnv(t, &captureSink{})
	env.s.deps.NewDriver = func(context.Context, string, AttachConfig) (core.Driver, DriverInfo, func(), error) {
		return nil, DriverInfo{}, nil, Errorf(CodeUsage, "bad option").WithDetails("field", "extra.networkLog.maxBytes")
	}
	a := do(t, env.unix, http.MethodPost, "/v1/devices/mock-1/attach", AttachConfig{Platform: "web"}, nil)
	e, _ := a.json(t)["error"].(map[string]any)
	details, _ := e["details"].(map[string]any)
	if a.status != http.StatusBadRequest || e["code"] != "USAGE" || details["field"] != "extra.networkLog.maxBytes" {
		t.Errorf("%d %s", a.status, a.body)
	}
}
