//go:build !darwin

package launchjob

import (
	"context"
	"errors"
	"testing"
)

func TestNoJobsOffMacOS(t *testing.T) {
	Main()
	if Coalesced() || Loaded("app.mason.browser-job.1.a") {
		t.Error("Coalesced or Loaded is true")
	}
	if err := Available(); !errors.Is(err, ErrUnavailable) {
		t.Errorf("Available: %v", err)
	}
	if p, err := Start(context.Background(), Spec{Path: "/bin/true"}); p != nil || !errors.Is(err, ErrUnavailable) {
		t.Errorf("Start: %v, %v", p, err)
	}
}
