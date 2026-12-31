//go:build !linux && !darwin

package holder

import "errors"

var errNoProcesses = errors.New("holder files are not used on this system")

func computer() (string, error) { return "", errNoProcesses }

func look(int) (*Process, error) { return nil, errNoProcesses }
