//go:build !darwin && !linux

package hubd

import (
	"context"
	"errors"
	"net/netip"
)

// otherReads is a platform with no peer check: a loopback forward
// resolves no pid set and closes every connection (errNoPeerCheck).
type otherReads struct{}

func platformPeerReads() peerReads { return otherReads{} }

func (otherReads) procs(func(string) bool) ([]proc, error) { return nil, errNoPeerCheck }

func (otherReads) owner() socketOwner { return otherReads{} }

func (otherReads) owns(context.Context, []int, netip.AddrPort, netip.AddrPort) (bool, error) {
	return false, errNoPeerCheck
}

func (otherReads) listeners(context.Context, []int, int) ([]listenSocket, error) {
	return nil, errNoListenerCheck
}

// errNoPeerCheck is the answer on a platform with no peer check: every
// loopback connection is closed.
var errNoPeerCheck = errors.New("this platform cannot tell a loopback connection's process")
