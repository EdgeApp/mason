package hubd

import (
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

func TestPubliclyShared_ShareLocal(t *testing.T) {
	cfg := &netshape.Config{Shared: []string{"mock-1"}}
	phone := daemon.DeviceInfo{ID: "mock-2", Platform: "android"}
	listed := daemon.DeviceInfo{ID: "mock-1", Platform: "mock"}
	computer := daemon.DeviceInfo{ID: daemon.ComputerID, Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind}
	cloud := daemon.DeviceInfo{ID: "df-1", Provider: "devicefarm"}
	for _, c := range []struct {
		d                 daemon.DeviceInfo
		without, withFlag bool
	}{
		{phone, false, true},
		{listed, true, true},
		{computer, false, false},
		{cloud, true, true},
	} {
		if got := publiclyShared(cfg, c.d, false); got != c.without {
			t.Errorf("%s without the flag: %t", c.d.ID, got)
		}
		if got := publiclyShared(cfg, c.d, true); got != c.withFlag {
			t.Errorf("%s with the flag: %t", c.d.ID, got)
		}
	}
	// The share line in the log and refusals names the flag.
	s := &Server{cfg: daemon.Config{ShareLocal: true}}
	if s.shareList() != "every local device but the computer (--share-local)" {
		t.Fatalf("shareList: %q", s.shareList())
	}
}
