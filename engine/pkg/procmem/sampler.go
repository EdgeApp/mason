package procmem

import "time"

// FormatTime is how memory answers write a time.
func FormatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
