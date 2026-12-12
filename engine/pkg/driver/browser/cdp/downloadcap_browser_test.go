package cdp

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// downloadServer serves /page, /file?n=<bytes>&name=<name> (a sized
// attachment) and /stream?name=<name> (an attachment of no length that
// never ends); gone receives a stream's name once its client has gone.
func downloadServer(t *testing.T) (srv *httptest.Server, gone chan string) {
	t.Helper()
	gone = make(chan string, 8)
	mux := http.NewServeMux()
	mux.HandleFunc("/page", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!DOCTYPE html><html><body><p>downloads</p></body></html>`)
	})
	mux.HandleFunc("/file", func(w http.ResponseWriter, r *http.Request) {
		n, _ := strconv.Atoi(r.URL.Query().Get("n"))
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="`+r.URL.Query().Get("name")+`"`)
		w.Header().Set("Content-Length", strconv.Itoa(n))
		_, _ = w.Write(make([]byte, n))
	})
	mux.HandleFunc("/stream", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="`+r.URL.Query().Get("name")+`"`)
		f, _ := w.(http.Flusher)
		chunk := make([]byte, 32<<10)
		for {
			if _, err := w.Write(chunk); err != nil {
				break
			}
			if f != nil {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(20 * time.Millisecond):
				continue
			}
			break
		}
		gone <- r.URL.Query().Get("name")
	})
	srv = httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, gone
}

// withDownloadCap sets the cap for one test.
func withDownloadCap(t *testing.T, n int64) {
	t.Helper()
	prev := downloadCap
	downloadCap = n
	t.Cleanup(func() { downloadCap = prev })
}

// startDownloads clicks a link to each URL once the wait has begun.
func startDownloads(d *Driver, urls ...string) {
	go func() {
		time.Sleep(300 * time.Millisecond)
		for _, u := range urls {
			_, _ = d.page.Eval(`(u) => { const a = document.createElement('a'); a.href = u; document.body.appendChild(a); a.click() }`, u)
			time.Sleep(200 * time.Millisecond)
		}
	}()
}

func waitStep(dir string) *flow.WaitForDownloadStep {
	return &flow.WaitForDownloadStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForDownload, TimeoutMs: 15000}, SaveTo: dir}
}

// dirNames lists dir's entries.
func dirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// sec-data.2: the cap counts across a lease's downloads. A first download
// under it is saved; a second that would take the total past it is
// canceled, fails its step naming the cap, and leaves no file; and once
// the cap is reached, a wait downloads nothing more.
func TestWaitForDownloadCapAcrossDownloads(t *testing.T) {
	const limit = 300 << 10
	withDownloadCap(t, limit)
	srv, _ := downloadServer(t)
	d := newTestDriver(t, srv.URL+"/page")
	defer d.Close()
	dir := t.TempDir()

	startDownloads(d, srv.URL+"/file?n=204800&name=first.bin")
	if r := d.Execute(waitStep(dir)); !r.Success {
		t.Fatalf("the first download: %v", r.Error)
	}
	startDownloads(d, srv.URL+"/file?n=204800&name=second.bin")
	r := d.Execute(waitStep(dir))
	if r.Success || !strings.Contains(r.Error.Error(), strconv.Itoa(limit)+" bytes in all") {
		t.Fatalf("the second download: %v", r.Error)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		names := dirNames(t, dir)
		if len(names) == 1 && names[0] == "first.bin" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the download directory holds %v", names)
		}
		time.Sleep(100 * time.Millisecond)
	}
	// The budget is the profile's (here the driver's own) and persists.
	d.downloads().add(limit)
	if r := d.Execute(waitStep(dir)); r.Success || !strings.Contains(r.Error.Error(), "has downloaded its") {
		t.Fatalf("a wait past the cap: %v", r.Error)
	}
}

// sec-data.2: a download of no stated length that grows past the cap is
// canceled while it runs: the server sees its client go, and the step
// fails naming the cap.
func TestWaitForDownloadCapStopsAnUnsizedDownload(t *testing.T) {
	const limit = 256 << 10
	withDownloadCap(t, limit)
	srv, gone := downloadServer(t)
	d := newTestDriver(t, srv.URL+"/page")
	defer d.Close()
	dir := t.TempDir()

	startDownloads(d, srv.URL+"/stream?name=endless.bin")
	r := d.Execute(waitStep(dir))
	if r.Success || !strings.Contains(r.Error.Error(), "would pass it: it was canceled") {
		t.Fatalf("an endless download: %v", r.Error)
	}
	select {
	case <-gone:
	case <-time.After(10 * time.Second):
		t.Fatal("the endless download was not canceled")
	}
	if used := d.downloads().total(); used <= limit || used > 64<<20 {
		t.Fatalf("the lease counted %d bytes", used)
	}
}

// sec-data.2: when a wait ends, every download still in progress is
// canceled: the wait saves a small file while an endless one runs, and
// the endless one's client goes.
func TestWaitForDownloadCancelsDownloadsInProgress(t *testing.T) {
	srv, gone := downloadServer(t)
	d := newTestDriver(t, srv.URL+"/page")
	defer d.Close()
	dir := t.TempDir()

	startDownloads(d, srv.URL+"/stream?name=endless.bin", srv.URL+"/file?n=1024&name=small.bin")
	step := waitStep(dir)
	step.AssertFilename = "small.bin"
	if r := d.Execute(step); !r.Success {
		t.Fatalf("the small download: %v", r.Error)
	}
	select {
	case name := <-gone:
		if name != "endless.bin" {
			t.Fatalf("%s went", name)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the endless download outlived its wait")
	}
}

func TestCapText(t *testing.T) {
	if got := capText(DownloadCapBytes); got != "5 GB" {
		t.Errorf("the cap: %q", got)
	}
	if got := capText(1000); got != "1000 bytes" {
		t.Errorf("1000: %q", got)
	}
}
