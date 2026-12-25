//go:build race

package cdp

// raceDetector: the race detector is on, which slows JSON about tenfold.
const raceDetector = true
