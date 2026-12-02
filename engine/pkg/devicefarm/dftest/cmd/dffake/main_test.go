package main

import (
	"bufio"
	"bytes"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

type lockedBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuf) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuf) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// dffake prints a URL that serves the fake, logs each operation with its
// key id, refuses another key id, and stops when told.
func TestRun(t *testing.T) {
	out, errOut := &lockedBuf{}, &lockedBuf{}
	stop := make(chan struct{})
	done := make(chan int, 1)
	go func() { done <- run([]string{"--listen", "127.0.0.1:0", "--require-access-key", "AKIDEXAMPLEP9TEST001"}, out, errOut, stop) }()
	var url string
	deadline := time.Now().Add(10 * time.Second)
	for url == "" && time.Now().Before(deadline) {
		sc := bufio.NewScanner(strings.NewReader(out.String()))
		for sc.Scan() {
			if u, ok := strings.CutPrefix(sc.Text(), "dffake listening on "); ok {
				url = u
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !strings.HasPrefix(url, "http://127.0.0.1:") {
		t.Fatalf("no URL: %q %q", out.String(), errOut.String())
	}
	get := func(key string) int {
		req, _ := http.NewRequest(http.MethodPost, url+"/", strings.NewReader(`{}`))
		req.Header.Set("X-Amz-Target", "DeviceFarm_20150623.GetAccountSettings")
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+key+"/20261202/us-west-2/devicefarm/aws4_request")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		return res.StatusCode
	}
	if code := get("AKIDEXAMPLEP9TEST001"); code != 200 {
		t.Fatalf("GetAccountSettings: %d", code)
	}
	if code := get("AKIDOTHER"); code != 400 {
		t.Fatalf("another key: %d", code)
	}
	if s := out.String(); !strings.Contains(s, "GetAccountSettings key=AKIDEXAMPLEP9TEST001") || !strings.Contains(s, "key=AKIDOTHER") {
		t.Fatalf("log %q", s)
	}
	close(stop)
	if code := <-done; code != 0 {
		t.Fatalf("exit %d", code)
	}
	// Usage errors.
	if code := run([]string{"extra"}, io.Discard, io.Discard, stop); code != 2 {
		t.Fatalf("an argument: %d", code)
	}
	if code := run([]string{"--nope"}, io.Discard, io.Discard, stop); code != 2 {
		t.Fatalf("an unknown flag: %d", code)
	}
	if code := run([]string{"--listen", "256.0.0.1:x"}, io.Discard, io.Discard, stop); code != 1 {
		t.Fatalf("a bad address: %d", code)
	}
}
