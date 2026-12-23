package appium

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// The debug log of a request never carries the text it types.
func TestRequestLogRedactsTypedText(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"value":null}`))
	}))
	defer server.Close()
	logPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	c := NewClient(server.URL)
	c.sessionID = "s1"
	if _, err := c.post("/session/s1/element/e1/value", map[string]interface{}{"text": "Tr0ub4dor&3"}); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(logPath)
	if strings.Contains(string(b), "Tr0ub4dor") || !strings.Contains(string(b), "<redacted, 11 chars>") {
		t.Errorf("log:\n%s", b)
	}
}

// inputText on iOS types through an element's value and, with no active
// element, key events: the debug log carries neither part of the text.
func TestInputTextIOSLogRedactsBothParts(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(logPath); err != nil {
		t.Fatal(err)
	}
	defer logger.Close()

	s := &partsServer{}
	d := startPartsServer(t, s, "ios")
	d.lastTappedElementID = "field"
	if result := d.inputText(&flow.InputTextStep{Text: "QZ"}); !result.Success {
		t.Fatalf("inputText failed: %s", result.Message)
	}

	s.check(t, []string{"type field", "value field Q", "focus ", "actions Z"})
	b, _ := os.ReadFile(logPath)
	if !strings.Contains(string(b), "/actions") {
		t.Fatalf("the log has no key events request:\n%s", b)
	}
	for _, letter := range []string{`"Q"`, `"Z"`} {
		if strings.Contains(string(b), letter) {
			t.Errorf("the log carries %s:\n%s", letter, b)
		}
	}
}
