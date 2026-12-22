//go:build !darwin

package daemon

// codeSignClones does nothing: only macOS browsers copy their app bundle.
func (s *sweeper) codeSignClones() {}
