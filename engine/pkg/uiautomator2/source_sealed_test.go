package uiautomator2

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const sealedError = `{"value":{"error":"unknown error","message":"java.lang.IllegalStateException: Cannot set AccessibilityNodeInfo's field 'mSealed' to 'true'"}}`

// sealedServer fails the first `failures` page-source reads with the mSealed
// error, then answers a hierarchy.
func sealedServer(t *testing.T, failures int32) (*Client, *atomic.Int32, func()) {
	t.Helper()
	var calls atomic.Int32
	client, server := newTestClientWithSession(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) <= failures {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(sealedError))
			return
		}
		_, _ = w.Write([]byte(`{"value":"<hierarchy><node/></hierarchy>"}`))
	})
	prev := sourceSealedRetry
	sourceSealedRetry = 10 * time.Millisecond
	return client, &calls, func() { sourceSealedRetry = prev; server.Close() }
}

func TestSourceRetriesOnceOnSealedNode(t *testing.T) {
	client, calls, done := sealedServer(t, 1)
	defer done()
	source, err := client.Source()
	if err != nil || !strings.Contains(source, "<hierarchy>") {
		t.Fatalf("Source = %q, %v", source, err)
	}
	if calls.Load() != 2 {
		t.Errorf("source read %d times, want 2", calls.Load())
	}
}

func TestSourceRetriesWhileTheTreeKeepsChanging(t *testing.T) {
	client, calls, done := sealedServer(t, sourceSealedRetries)
	defer done()
	source, err := client.Source()
	if err != nil || !strings.Contains(source, "<hierarchy>") {
		t.Fatalf("Source = %q, %v", source, err)
	}
	if calls.Load() != sourceSealedRetries+1 {
		t.Errorf("source read %d times, want %d", calls.Load(), sourceSealedRetries+1)
	}
}

func TestSourceSealedPastTheRetriesFails(t *testing.T) {
	client, calls, done := sealedServer(t, sourceSealedRetries+1)
	defer done()
	if _, err := client.Source(); err == nil || !strings.Contains(err.Error(), "mSealed") {
		t.Fatalf("Source error = %v, want the mSealed error", err)
	}
	if calls.Load() != sourceSealedRetries+1 {
		t.Errorf("source read %d times, want %d", calls.Load(), sourceSealedRetries+1)
	}
}

func TestSourceOtherErrorIsNotRetried(t *testing.T) {
	var calls atomic.Int32
	client, server := newTestClientWithSession(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"value":{"error":"unknown error","message":"boom"}}`))
	})
	defer server.Close()
	if _, err := client.Source(); err == nil {
		t.Fatal("Source succeeded")
	}
	if calls.Load() != 1 {
		t.Errorf("source read %d times, want 1", calls.Load())
	}
}

func TestSourceStopsRetryingPastItsBudget(t *testing.T) {
	var calls atomic.Int32
	client, server := newTestClientWithSession(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		// Each failing read is slow, as UiAutomator2's is while the screen animates.
		time.Sleep(40 * time.Millisecond)
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(sealedError))
	})
	prevRetry, prevBudget := sourceSealedRetry, sourceSealedBudget
	sourceSealedRetry, sourceSealedBudget = 10*time.Millisecond, 100*time.Millisecond
	defer func() { sourceSealedRetry, sourceSealedBudget = prevRetry, prevBudget; server.Close() }()
	started := time.Now()
	if _, err := client.Source(); err == nil || !strings.Contains(err.Error(), "mSealed") {
		t.Fatalf("Source error = %v, want the mSealed error", err)
	}
	if n := calls.Load(); n < 2 || n >= sourceSealedRetries+1 {
		t.Errorf("source read %d times, want more than once and fewer than %d", n, sourceSealedRetries+1)
	}
	if elapsed := time.Since(started); elapsed > 300*time.Millisecond {
		t.Errorf("Source took %s, past its budget", elapsed)
	}
}

// daemonLog points pkg/logger at a temp file, as the daemon's logger.Init
// does, leaving the client's request trace on its default (discarded).
func daemonLog(t *testing.T) func() string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return func() string {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
}

func TestSourceLogsEachSealedRetry(t *testing.T) {
	read := daemonLog(t)
	client, _, done := sealedServer(t, 3)
	defer done()
	if _, err := client.Source(); err != nil {
		t.Fatalf("Source: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(read()), "\n")
	if len(lines) != 3 {
		t.Fatalf("daemon log has %d lines, want 3:\n%s", len(lines), read())
	}
	re := regexp.MustCompile(`\[WARN\] source: mSealed \(retry (\d)/4, elapsed (\d+\.\d)s\): unknown error: .*mSealed`)
	for i, line := range lines {
		m := re.FindStringSubmatch(line)
		if m == nil {
			t.Fatalf("line %d = %q, want the retry line", i, line)
		}
		if m[1] != strconv.Itoa(i+1) {
			t.Errorf("line %d names retry %s, want %d", i, m[1], i+1)
		}
	}
}

func TestSourceGivesUpWithSealedSourceError(t *testing.T) {
	read := daemonLog(t)
	client, _, done := sealedServer(t, sourceSealedRetries+1)
	defer done()
	_, err := client.Source()
	var sealed *SealedSourceError
	if !errors.As(err, &sealed) {
		t.Fatalf("Source error = %#v, want *SealedSourceError", err)
	}
	if sealed.Retries != sourceSealedRetries || sealed.Elapsed <= 0 {
		t.Errorf("SealedSourceError = %+v", sealed)
	}
	msg := err.Error()
	for _, want := range []string{"mSealed after 4 retries in ", "s: unknown error"} {
		if !strings.Contains(msg, want) {
			t.Errorf("error %q lacks %q", msg, want)
		}
	}
	if errors.Unwrap(err) == nil || !strings.Contains(errors.Unwrap(err).Error(), "mSealed") {
		t.Errorf("error unwraps to %v, want the last read's error", errors.Unwrap(err))
	}
	log := read()
	if n := strings.Count(log, "(retry "); n != sourceSealedRetries {
		t.Errorf("log has %d retry lines, want %d:\n%s", n, sourceSealedRetries, log)
	}
	if !strings.Contains(log, "source: mSealed (gave up after 4/4 retries, elapsed ") {
		t.Errorf("log lacks the give-up line:\n%s", log)
	}
}

func TestSourceOtherErrorIsReturnedAsIs(t *testing.T) {
	read := daemonLog(t)
	client, server := newTestClientWithSession(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"value":{"error":"unknown error","message":"boom"}}`))
	})
	defer server.Close()
	_, err := client.Source()
	var sealed *SealedSourceError
	if err == nil || errors.As(err, &sealed) || err.Error() != "unknown error: boom" {
		t.Fatalf("Source error = %#v, want the server's error unwrapped", err)
	}
	if log := read(); log != "" {
		t.Errorf("a non-sealed error logged %q", log)
	}
}

func TestSealedSourceErrorMessage(t *testing.T) {
	err := &SealedSourceError{Retries: 2, Elapsed: 1234 * time.Millisecond, Err: errors.New("mSealed boom")}
	if got := err.Error(); got != "page source failed with mSealed after 2 retries in 1.2s: mSealed boom" {
		t.Errorf("Error() = %q", got)
	}
}
