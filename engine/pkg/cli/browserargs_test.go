package cli

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/urfave/cli/v2"
)

func TestBrowserArg_OnTest(t *testing.T) {
	for _, args := range [][]string{
		{"test", "--browser-arg=--window-size=1440,900", "--browser-arg", "--mute-audio", "f.yaml"},
		{"--browser-arg=--window-size=1440,900", "--browser-arg", "--mute-audio", "test", "f.yaml"},
		{"--browser-arg=--window-size=1440,900", "test", "--browser-arg=--mute-audio", "f.yaml"},
	} {
		*browserArgFlag.Value.(*argList) = nil
		var got []string
		test := *testCommand
		test.Action = func(c *cli.Context) error { got = browserArgsOf(c); return nil }
		app := &cli.App{Name: "mason", Flags: append(slices.Clone(GlobalFlags), testCommand.Flags...), Commands: []*cli.Command{&test}}
		if err := app.Run(append([]string{"mason"}, args...)); err != nil {
			t.Fatal(err)
		}
		if want := []string{"--window-size=1440,900", "--mute-audio"}; !reflect.DeepEqual(got, want) {
			t.Errorf("%v = %q", args, got)
		}
	}
	*browserArgFlag.Value.(*argList) = nil
	if got := buildWebDriverConfig(&RunConfig{BrowserArgs: []string{"--a=1,2"}}).LaunchArgs; !reflect.DeepEqual(got, []string{"--a=1,2"}) {
		t.Errorf("driver config = %q", got)
	}
}

func TestBrowserArg_OnAttach(t *testing.T) {
	o, _, err := parseDaemonArgs([]string{"--browser-arg=--window-size=1440,900", "--device", "web-1", "--browser-arg=--mute-audio"}, attachCmdFlags, nil)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"--window-size=1440,900", "--mute-audio"}; !reflect.DeepEqual(o.Attach.Extra["browserArgs"], want) {
		t.Errorf("browserArgs = %q", o.Attach.Extra["browserArgs"])
	}
	if _, _, err := parseDaemonArgs([]string{"--browser-arg=--user-data-dir=/x"}, attachCmdFlags, nil); !isCode(err, daemon.CodeUsage) {
		t.Errorf("an owned flag: %v", err)
	}
}

func TestAttachBrowserArgs(t *testing.T) {
	got, err := attachBrowserArgs(map[string]any{"browserArgs": []any{"--window-size=1440,900", "--mute-audio"}})
	if err != nil || !reflect.DeepEqual(got, []string{"--window-size=1440,900", "--mute-audio"}) {
		t.Errorf("%q, %v", got, err)
	}
	if got, err := attachBrowserArgs(map[string]any{"browserArgs": []string{"--a"}}); err != nil || len(got) != 1 {
		t.Errorf("%q, %v", got, err)
	}
	if got, err := attachBrowserArgs(nil); err != nil || got != nil {
		t.Errorf("none: %q, %v", got, err)
	}
	for _, bad := range []any{"--mute-audio", nil, true, []any{"--mute-audio", 3}, []any{"mute-audio"}, []any{"--headless"}, map[string]any{"a": "b"}} {
		_, _, _, err := daemonNewDriver(context.Background(), "web-1", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"browserArgs": bad}})
		var de *daemon.Error
		if !errors.As(err, &de) || de.Code != daemon.CodeUsage || !strings.Contains(de.Message, "rowser") {
			t.Errorf("%v: %v", bad, err)
		}
	}
}
