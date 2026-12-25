package devicelab

import (
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// noSuchStep is a step type no driver has a case for.
type noSuchStep struct{ flow.BaseStep }

// A step the driver has no case for fails and names its type.
func TestExecute_UnknownStepNamesItsType(t *testing.T) {
	res := (New(nil, nil, nil)).Execute(&noSuchStep{})
	if res.Success || res.Error == nil || !strings.Contains(res.Error.Error(), "*devicelab.noSuchStep") {
		t.Errorf("%+v", res)
	}
}
