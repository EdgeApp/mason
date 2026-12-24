package launchjob

import (
	"syscall"
	"testing"
	"time"
)

func TestTimersCoalesced(t *testing.T) {
	const s, l, x = 44 * time.Millisecond, 45 * time.Millisecond, 0 // short, long, interrupted
	interrupted := make([]time.Duration, 40)
	for _, tc := range []struct {
		name    string
		samples []time.Duration
		want    bool
		calls   int
	}{
		{"all short", []time.Duration{s, s, s, s, s, s, s, l}, false, 7},
		{"all long", []time.Duration{l, l, l}, true, 2},
		{"one stall", []time.Duration{s, s, l, s, s, s, s, s}, false, 8},
		{"the last two long", []time.Duration{s, s, s, s, s, s, l, l}, true, 8},
		{"mostly short", []time.Duration{l, s, s, s, s, s, l}, true, 7},
		{"interrupted calls are not counted, short", []time.Duration{x, s, s, x, s, s, x, s, s, s}, false, 10},
		{"interrupted calls are not counted, long", []time.Duration{x, l, x, x, l}, true, 5},
		{"interrupted for ever", interrupted, true, 20},
		{"interrupted too often to tell", append([]time.Duration{s, s, s, l, s, s, s}, interrupted...), true, 20},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			got := timersCoalesced(func() (time.Duration, error) {
				took := tc.samples[calls]
				calls++
				if took == x {
					return time.Second, syscall.EINTR
				}
				return took, nil
			})
			if got != tc.want || calls != tc.calls {
				t.Errorf("got %v after %d calls, want %v after %d", got, calls, tc.want, tc.calls)
			}
		})
	}
}

// A yes is kept; a no is measured again.
func TestOnlyCoalescedIsKept(t *testing.T) {
	calls, took := 0, 17*time.Millisecond
	c := timerCheck{sample: func() (time.Duration, error) {
		calls++
		return took, nil
	}}
	for _, step := range []struct {
		took  time.Duration
		want  bool
		calls int
	}{
		{17 * time.Millisecond, false, 7},
		{17 * time.Millisecond, false, 14},
		{80 * time.Millisecond, true, 16},
		{17 * time.Millisecond, true, 16},
	} {
		took = step.took
		if got := c.coalesced(); got != step.want || calls != step.calls {
			t.Errorf("got %v after %d calls, want %v after %d", got, calls, step.want, step.calls)
		}
	}
}

func TestSelectSleep(t *testing.T) {
	if took, err := selectSleep(); err == nil && took < 15*time.Millisecond {
		t.Errorf("a 16 ms sleep took %v", took)
	}
}
