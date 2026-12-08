package wda

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// fakeContentSize stands in for core.RunXcrun: it keeps a simulator's
// content_size and records each call.
type fakeContentSize struct {
	size    string
	calls   []string
	failSet bool
	failGet bool
	ignore  bool // a set that does not take
	ios26   bool // read back as an iOS 26 simulator does: Small, extra-Small
}

func (f *fakeContentSize) install(t *testing.T) {
	t.Helper()
	old := core.RunXcrun
	core.RunXcrun = func(args ...string) ([]byte, error) {
		f.calls = append(f.calls, strings.Join(args, " "))
		if len(args) == 5 { // simctl ui <udid> content_size <value>
			if f.failSet {
				return []byte("Invalid device state"), errors.New("exit status 1")
			}
			if !f.ignore {
				f.size = args[4]
			}
			return nil, nil
		}
		if f.failGet {
			return []byte("No devices are booted."), errors.New("exit status 149")
		}
		out := f.size
		if f.ios26 {
			out = strings.Replace(out, "small", "Small", 1)
		}
		return []byte(out + "\n"), nil
	}
	t.Cleanup(func() { core.RunXcrun = old })
}

func simTextSizeDriver() *Driver {
	return &Driver{client: &Client{}, info: &core.PlatformInfo{Platform: "ios", IsSimulator: true}, udid: "00000000-FAKE-UDID"}
}

func mustTextSize(t *testing.T, name string) core.TextSize {
	t.Helper()
	s, err := core.ParseTextSize(name)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

const (
	simGet = "simctl ui 00000000-FAKE-UDID content_size"
)

func simSet(v string) string { return simGet + " " + v }

// U5: the first set reads the start, then sets and reads back; a second set
// does not read the start again; reset sets the kept start; the session's
// end sets it with no read-back.
func TestTextSizeSimulator_SetResetAndEnd(t *testing.T) {
	x := &fakeContentSize{size: "medium"}
	x.install(t)
	d := simTextSizeDriver()

	r, err := d.SetTextSize(mustTextSize(t, "accessibilityExtraLarge"), "com.ignored")
	if err != nil {
		t.Fatal(err)
	}
	if r != (core.TextSizeResult{Size: "accessibilityExtraLarge", Previous: "medium", Scope: "simulator"}) {
		t.Errorf("set = %+v", r)
	}
	r, err = d.SetTextSize(mustTextSize(t, "default"), "")
	if err != nil || r.Size != "large" || r.Previous != "accessibilityExtraLarge" {
		t.Errorf("second set = %+v, %v", r, err)
	}
	r, err = d.ResetTextSize()
	if err != nil || r != (core.TextSizeResult{Size: "medium", Previous: "large", Scope: "simulator"}) {
		t.Errorf("reset = %+v, %v", r, err)
	}
	want := []string{
		simGet, simSet("accessibility-extra-large"), simGet,
		simSet("large"), simGet,
		simSet("medium"), simGet,
	}
	if strings.Join(x.calls, "\n") != strings.Join(want, "\n") {
		t.Errorf("calls:\n%s\nwant:\n%s", strings.Join(x.calls, "\n"), strings.Join(want, "\n"))
	}
	// After the reset nothing is left for the session's end.
	x.calls = nil
	if err := d.EndTextSize(); err != nil || len(x.calls) != 0 {
		t.Errorf("end after reset: %v, calls %v", err, x.calls)
	}
}

// An iOS 26 simulator reads small and extra-small back capitalised: a set
// to either, and a set from either, still work and reset to the start.
func TestTextSizeSimulator_IOS26CapitalisedReadBack(t *testing.T) {
	x := &fakeContentSize{size: "extra-small", ios26: true}
	x.install(t)
	d := simTextSizeDriver()
	r, err := d.SetTextSize(mustTextSize(t, "accessibilityExtraLarge"), "")
	if err != nil || r.Previous != "extraSmall" {
		t.Fatalf("set from extra-Small = %+v, %v", r, err)
	}
	for _, name := range []string{"small", "extraSmall"} {
		if r, err := d.SetTextSize(mustTextSize(t, name), ""); err != nil || r.Size != name {
			t.Errorf("set %s = %+v, %v", name, r, err)
		}
	}
	r, err = d.ResetTextSize()
	if err != nil || r.Size != "extraSmall" || x.size != "extra-small" {
		t.Errorf("reset = %+v, %v, size %s", r, err, x.size)
	}
}

func TestTextSizeSimulator_EndSetsTheStartWithoutReadBack(t *testing.T) {
	x := &fakeContentSize{size: "small"}
	x.install(t)
	d := simTextSizeDriver()
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), ""); err != nil {
		t.Fatal(err)
	}
	x.calls = nil
	if err := d.EndTextSize(); err != nil {
		t.Fatal(err)
	}
	if strings.Join(x.calls, "|") != simSet("small") || x.size != "small" {
		t.Errorf("end calls = %v, size %s", x.calls, x.size)
	}
	x.calls = nil
	if err := d.EndTextSize(); err != nil || len(x.calls) != 0 {
		t.Errorf("a second end: %v, calls %v", err, x.calls)
	}
}

func TestTextSizeSimulator_ResetWithNothingSetReadsOnly(t *testing.T) {
	x := &fakeContentSize{size: "extra-large"}
	x.install(t)
	d := simTextSizeDriver()
	r, err := d.ResetTextSize()
	if err != nil || r.Size != "extraLarge" || r.Previous != "extraLarge" || strings.Join(x.calls, "|") != simGet {
		t.Errorf("reset = %+v, %v, calls %v", r, err, x.calls)
	}
}

// A simctl error is an error result.
func TestTextSizeSimulator_Errors(t *testing.T) {
	for _, c := range []struct {
		name string
		x    fakeContentSize
		want string
	}{
		{"read fails", fakeContentSize{size: "large", failGet: true}, "No devices are booted"},
		{"set fails", fakeContentSize{size: "large", failSet: true}, "Invalid device state"},
		{"set does not take", fakeContentSize{size: "large", ignore: true}, "the simulator reads large"},
		{"unknown size", fakeContentSize{size: "unknown"}, `"unknown"`},
	} {
		t.Run(c.name, func(t *testing.T) {
			x := c.x
			x.install(t)
			_, err := simTextSizeDriver().SetTextSize(mustTextSize(t, "small"), "")
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("err = %v, want %q", err, c.want)
			}
		})
	}
	x := &fakeContentSize{size: "large"}
	x.install(t)
	d := simTextSizeDriver()
	if _, err := d.SetTextSize(mustTextSize(t, "small"), ""); err != nil {
		t.Fatal(err)
	}
	x.failSet = true
	if _, err := d.ResetTextSize(); err == nil {
		t.Error("a failed reset succeeded")
	}
	x.failSet, x.failGet = false, true
	if _, err := (simTextSizeDriver()).ResetTextSize(); err == nil {
		t.Error("a reset whose read fails succeeded")
	}
	noUDID := &Driver{client: &Client{}, info: &core.PlatformInfo{Platform: "ios", IsSimulator: true}}
	if _, err := noUDID.SetTextSize(mustTextSize(t, "small"), ""); err == nil || !strings.Contains(err.Error(), "UDID") {
		t.Errorf("no UDID: %v", err)
	}
	noUDID.text.start = &core.TextSize{Name: "large", Simctl: "large"}
	if err := noUDID.EndTextSize(); err == nil || !strings.Contains(err.Error(), "UDID") {
		t.Errorf("no UDID end: %v", err)
	}
}

// fakeLaunchWDA records the launches and terminates a physical iPhone's
// WebDriverAgent receives.
type fakeLaunchWDA struct {
	mu         sync.Mutex
	calls      []string
	failLaunch bool
}

func (f *fakeLaunchWDA) seen() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.calls, "; ")
}

func (f *fakeLaunchWDA) reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = nil
}

func (f *fakeLaunchWDA) server(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var body struct {
			BundleID  string   `json:"bundleId"`
			Arguments []string `json:"arguments"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case strings.HasSuffix(r.URL.Path, "/wda/apps/launch"):
			f.calls = append(f.calls, fmt.Sprintf("launch %s %v", body.BundleID, body.Arguments))
			if f.failLaunch {
				w.WriteHeader(http.StatusInternalServerError)
				jsonResponse(w, map[string]interface{}{"value": map[string]interface{}{"error": "unknown error", "message": "launch refused"}})
				return
			}
		case strings.HasSuffix(r.URL.Path, "/wda/apps/terminate"):
			f.calls = append(f.calls, "terminate "+body.BundleID)
		}
		jsonResponse(w, map[string]interface{}{"value": true})
	}))
	t.Cleanup(srv.Close)
	return srv
}

func physicalTextSizeDriver(t *testing.T, f *fakeLaunchWDA) *Driver {
	t.Helper()
	return createTestDriver(f.server(t))
}

const axL = "-UIPreferredContentSizeCategoryName UICTContentSizeCategoryAccessibilityL"

// U6: set relaunches the last launch with its arguments plus the size; a
// later launchApp carries it; reset relaunches without it; the session's end
// terminates the app and launches nothing.
func TestTextSizePhysical_RelaunchesTheLastLaunch(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	if r := d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app", Arguments: map[string]interface{}{"mode": "demo"}}); !r.Success {
		t.Fatal(r.Message)
	}
	if got := f.seen(); got != "terminate com.example.app; launch com.example.app [-mode demo]" {
		t.Fatalf("launchApp = %s", got)
	}
	f.reset()

	r, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "")
	if err != nil {
		t.Fatal(err)
	}
	if r != (core.TextSizeResult{Size: "accessibilityLarge", Previous: "device", Scope: "app", AppID: "com.example.app"}) {
		t.Errorf("set = %+v", r)
	}
	if got, want := f.seen(), "terminate com.example.app; launch com.example.app [-mode demo "+axL+"]"; got != want {
		t.Errorf("set:\n %s\nwant\n %s", got, want)
	}
	f.reset()

	// A later launchApp carries the size.
	if r := d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"}); !r.Success {
		t.Fatal(r.Message)
	}
	if got, want := f.seen(), "terminate com.example.app; launch com.example.app ["+axL+"]"; got != want {
		t.Errorf("launchApp while set:\n %s\nwant\n %s", got, want)
	}
	f.reset()

	r, err = d.SetTextSize(mustTextSize(t, "small"), "")
	if err != nil || r.Previous != "accessibilityLarge" {
		t.Errorf("second set = %+v, %v", r, err)
	}
	f.reset()

	r, err = d.ResetTextSize()
	if err != nil || r != (core.TextSizeResult{Size: "device", Previous: "small", Scope: "app", AppID: "com.example.app"}) {
		t.Errorf("reset = %+v, %v", r, err)
	}
	if got := f.seen(); got != "terminate com.example.app; launch com.example.app []" {
		t.Errorf("reset = %s", got)
	}
	f.reset()
	if err := d.EndTextSize(); err != nil || f.seen() != "" {
		t.Errorf("end after reset: %v, %s", err, f.seen())
	}
}

func TestTextSizePhysical_AppIDWins(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	f.reset()
	r, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "com.example.other")
	if err != nil || r.AppID != "com.example.other" {
		t.Fatalf("set = %+v, %v", r, err)
	}
	if got, want := f.seen(), "terminate com.example.other; launch com.example.other ["+axL+"]"; got != want {
		t.Errorf("set:\n %s\nwant\n %s", got, want)
	}
}

// Neither a launch nor appId: USAGE, and nothing is sent.
func TestTextSizePhysical_NoAppIsUsage(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	_, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "")
	var usage *core.UsageError
	if !errors.As(err, &usage) || !strings.Contains(err.Error(), "launch it first or name appId") {
		t.Fatalf("err = %v", err)
	}
	if f.seen() != "" {
		t.Errorf("sent %s", f.seen())
	}
}

// A reset with nothing set sends nothing; the session's end with nothing set
// sends nothing.
func TestTextSizePhysical_NothingSet(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	r, err := d.ResetTextSize()
	if err != nil || r.Size != "device" || r.Previous != "device" {
		t.Errorf("reset = %+v, %v", r, err)
	}
	if err := d.EndTextSize(); err != nil {
		t.Error(err)
	}
	if f.seen() != "" {
		t.Errorf("sent %s", f.seen())
	}
}

// The session's end clears the size and sends one terminateApp, no launch.
func TestTextSizePhysical_EndTerminatesOnce(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), ""); err != nil {
		t.Fatal(err)
	}
	f.reset()
	if err := d.EndTextSize(); err != nil {
		t.Fatal(err)
	}
	if got := f.seen(); got != "terminate com.example.app" {
		t.Errorf("end = %s", got)
	}
	f.reset()
	// The size is gone: the next launch carries no argument.
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app", Arguments: map[string]interface{}{"mode": "demo"}})
	if got := f.seen(); got != "terminate com.example.app; launch com.example.app [-mode demo]" {
		t.Errorf("launch after end = %s", got)
	}
}

// Two apps took the size: reset relaunches the last launched without it and
// stops the other; the end terminates both.
func TestTextSizePhysical_TwoApps(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), ""); err != nil {
		t.Fatal(err)
	}
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.other"})
	f.reset()
	if _, err := d.ResetTextSize(); err != nil {
		t.Fatal(err)
	}
	if got := f.seen(); got != "terminate com.example.app; terminate com.example.other; launch com.example.other []" {
		t.Errorf("reset = %s", got)
	}

	f.reset()
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	d.SetTextSize(mustTextSize(t, "small"), "")
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.other"})
	f.reset()
	if err := d.EndTextSize(); err != nil {
		t.Fatal(err)
	}
	if got := f.seen(); got != "terminate com.example.app; terminate com.example.other" {
		t.Errorf("end = %s", got)
	}
}

func TestTextSizePhysical_LaunchFailureIsAnError(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	f.failLaunch = true
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), ""); err == nil || !strings.Contains(err.Error(), "launch refused") {
		t.Errorf("set err = %v", err)
	}
	f.failLaunch = false
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), ""); err != nil {
		t.Fatal(err)
	}
	f.failLaunch = true
	if _, err := d.ResetTextSize(); err == nil {
		t.Error("a reset whose relaunch fails succeeded")
	}
}

// A reset whose relaunch fails clears the size, so the next launchApp
// carries none, but the session's end still terminates the app that took
// it, which may still be running at the size.
func TestTextSizePhysical_FailedResetEndStillTerminates(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), ""); err != nil {
		t.Fatal(err)
	}
	f.failLaunch = true
	if _, err := d.ResetTextSize(); err == nil {
		t.Fatal("a reset whose relaunch fails succeeded")
	}
	f.failLaunch = false
	if d.text.size.Category != "" || !slices.Equal(d.text.apps, []string{"com.example.app"}) {
		t.Errorf("after a failed reset: %+v", d.text)
	}
	f.reset()
	if err := d.EndTextSize(); err != nil {
		t.Fatal(err)
	}
	if got := f.seen(); got != "terminate com.example.app" {
		t.Errorf("end after a failed reset = %q", got)
	}
}

// A set whose relaunch fails leaves no size behind: the next launchApp
// carries no argument, nothing is noted for the session's end, and a size
// set before it stands as it was.
func TestTextSizePhysical_FailedSetIsRolledBack(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	f.failLaunch = true
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "com.example.other"); err == nil {
		t.Fatal("a set whose relaunch fails succeeded")
	}
	f.failLaunch = false
	f.reset()
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.other"})
	if got := f.seen(); !strings.HasSuffix(got, "launch com.example.other []") {
		t.Errorf("launchApp after a failed set = %s", got)
	}
	f.reset()
	if err := d.EndTextSize(); err != nil || f.seen() != "" {
		t.Errorf("end after a failed set: %v, %s", err, f.seen())
	}

	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app"})
	if _, err := d.SetTextSize(mustTextSize(t, "small"), ""); err != nil {
		t.Fatal(err)
	}
	f.failLaunch = true
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "com.example.other"); err == nil {
		t.Fatal("a set whose relaunch fails succeeded")
	}
	f.failLaunch = false
	if d.text.size.Name != "small" || !slices.Equal(d.text.apps, []string{"com.example.app"}) {
		t.Errorf("after a failed second set: %+v", d.text)
	}
}

// A set naming another app keeps the last launchApp's record, so a later set
// with no appId relaunches that app with its arguments.
func TestTextSizePhysical_AppIDKeepsTheLastLaunch(t *testing.T) {
	f := &fakeLaunchWDA{}
	d := physicalTextSizeDriver(t, f)
	d.launchApp(&flow.LaunchAppStep{AppID: "com.example.app", Arguments: map[string]interface{}{"mode": "demo"}})
	if _, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "com.example.other"); err != nil {
		t.Fatal(err)
	}
	f.reset()
	r, err := d.SetTextSize(mustTextSize(t, "accessibilityLarge"), "")
	if err != nil || r.AppID != "com.example.app" {
		t.Fatalf("set = %+v, %v", r, err)
	}
	if got, want := f.seen(), "terminate com.example.app; launch com.example.app [-mode demo "+axL+"]"; got != want {
		t.Errorf("set:\n %s\nwant\n %s", got, want)
	}
}

func TestTextSize_TVOSRefuses(t *testing.T) {
	d := &Driver{client: &Client{}, info: &core.PlatformInfo{Platform: "tvos"}, isTV: true}
	var unsupported *core.UnsupportedError
	if _, err := d.SetTextSize(mustTextSize(t, "small"), "com.example.app"); !errors.As(err, &unsupported) {
		t.Errorf("set err = %v", err)
	}
	if _, err := d.ResetTextSize(); !errors.As(err, &unsupported) {
		t.Errorf("reset err = %v", err)
	}
	if err := d.EndTextSize(); err != nil {
		t.Errorf("end err = %v", err)
	}
}

var _ core.TextSizeController = (*Driver)(nil)
