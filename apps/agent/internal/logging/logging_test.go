package logging

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLoggerWritesJSONLinesToStdoutAndStderr(t *testing.T) {
	var stdout, stderr strings.Builder
	logger := New("info")
	logger.SetStreams(&stdout, &stderr)
	logger.Debug("hidden", nil)
	logger.Info("hello", map[string]any{"count": 2})
	logger.Warn("careful", map[string]any{"error": os.ErrPermission})
	logger.Error("boom", nil)

	outLines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(outLines) != 1 {
		t.Fatalf("stdout lines = %d: %q", len(outLines), stdout.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(outLines[0]), &decoded); err != nil {
		t.Fatalf("stdout JSON: %v", err)
	}
	if decoded["level"] != "info" || decoded["message"] != "hello" || decoded["component"] != "agent" {
		t.Fatalf("decoded = %+v", decoded)
	}
	if _, ok := decoded["time"]; !ok {
		t.Fatal("missing time field")
	}
	if errLines := strings.Split(strings.TrimSpace(stderr.String()), "\n"); len(errLines) != 2 {
		t.Fatalf("stderr lines = %d: %q", len(errLines), stderr.String())
	}
}

func TestLoggerRedactsSensitiveFields(t *testing.T) {
	var stdout, stderr strings.Builder
	sinkPath := filepath.Join(t.TempDir(), "logs", "agent.log")
	sink, err := NewRotatingFileSink(sinkPath, 1<<20, 2)
	if err != nil {
		t.Fatal(err)
	}
	logger := NewWithSinks("debug", sink)
	logger.SetStreams(&stdout, &stderr)
	logger.Info("test", map[string]any{
		"credential":      "super-secret-credential",
		"enrollmentToken": "enr_supersecrettoken",
		"password":        "hunter2",
		"Authorization":   "Bearer topsecret",
		"nested": map[string]any{
			"apiKey":   "key-value-secret",
			"safe":     "visible",
			"deepList": []any{map[string]any{"secret": "list-secret"}},
		},
		"collector": "cpu",
	})
	logger.Info("other", map[string]any{"token": "another-token"})
	if err := logger.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(sinkPath)
	if err != nil {
		t.Fatal(err)
	}
	combined := stdout.String() + stderr.String() + string(raw)
	for _, secret := range []string{
		"super-secret-credential", "enr_supersecrettoken", "hunter2",
		"topsecret", "key-value-secret", "list-secret", "another-token",
	} {
		if strings.Contains(combined, secret) {
			t.Errorf("log output leaked secret %q: %s", secret, combined)
		}
	}
	if !strings.Contains(combined, "[REDACTED]") {
		t.Fatalf("expected redaction marker in logs: %s", combined)
	}
	if !strings.Contains(combined, `"collector":"cpu"`) || !strings.Contains(combined, `"safe":"visible"`) {
		t.Fatalf("non-sensitive fields should remain: %s", combined)
	}
}

func TestRotatingFileSinkBoundsFilesAndRotates(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	path := filepath.Join(dir, "agent.log")
	sink, err := NewRotatingFileSink(path, 120, 2)
	if err != nil {
		t.Fatal(err)
	}
	logger := NewWithSinks("info", sink)
	logger.SetStreams(discardWriter{}, discardWriter{})
	for index := 0; index < 80; index++ {
		logger.Info("rotation test line", map[string]any{"index": index, "padding": strings.Repeat("x", 40)})
	}
	if err := logger.Close(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) > 3 {
		t.Fatalf("rotation left too many files: %d", len(entries))
	}
	if len(entries) < 2 {
		t.Fatalf("expected rotation to create archives, got %d files", len(entries))
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			t.Fatal(err)
		}
		if info.Size() > 400 {
			t.Fatalf("rotated file %s too large: %d", entry.Name(), info.Size())
		}
	}
	active, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(active), "rotation test line") {
		t.Fatalf("active log missing expected content")
	}
}

func TestRotatingFileSinkReopensAfterRestart(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	path := filepath.Join(dir, "agent.log")
	sink, err := NewRotatingFileSink(path, 1<<20, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := sink.WriteLine(Info, []byte(`{"message":"first"}`)); err != nil {
		t.Fatal(err)
	}
	if err := sink.Close(); err != nil {
		t.Fatal(err)
	}
	sink, err = NewRotatingFileSink(path, 1<<20, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := sink.WriteLine(Info, []byte(`{"message":"second"}`)); err != nil {
		t.Fatal(err)
	}
	_ = sink.Close()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "first") || !strings.Contains(string(raw), "second") {
		t.Fatalf("reopened log missing lines: %s", raw)
	}
}

func TestNewServiceLoggerOnUnixKeepsForegroundLogger(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("unix behavior")
	}
	logger, err := NewServiceLogger("info", "")
	if err != nil {
		t.Fatal(err)
	}
	defer logger.Close()
	var stdout, stderr strings.Builder
	logger.SetStreams(&stdout, &stderr)
	logger.Info("service test", nil)
	if !strings.Contains(stdout.String(), "service test") {
		t.Fatalf("unexpected stdout: %q", stdout.String())
	}
}

func TestFormatEventMessage(t *testing.T) {
	payload, _ := json.Marshal(map[string]any{
		"time": "2026-01-01T00:00:00Z", "level": "warn", "component": "agent",
		"message": "careful", "b": 2, "a": "one",
	})
	message := formatEventMessage(payload)
	for _, want := range []string{"Rackonte Agent [warn]: careful", "a=one", "b=2"} {
		if !strings.Contains(message, want) {
			t.Errorf("event message missing %q: %s", want, message)
		}
	}
	if strings.Contains(message, "2026-01-01") {
		t.Errorf("event message should not duplicate timestamp: %s", message)
	}
}

// keep time imported for deterministic formatting helpers if extended later.
var _ = time.RFC3339

type discardWriter struct{}

func (discardWriter) Write(p []byte) (int, error) { return len(p), nil }
