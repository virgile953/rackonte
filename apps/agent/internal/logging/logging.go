// Package logging emits structured JSON lines compatible with the existing
// agent's log shape. Additional sinks (rotating protected file and Windows
// Event Log) are attached for service mode; foreground logging keeps writing
// JSON to stdout/stderr.
package logging

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

type Level int

const (
	Debug Level = 10
	Info  Level = 20
	Warn  Level = 30
	Error Level = 40
)

var levels = map[string]Level{
	"debug": Debug,
	"info":  Info,
	"warn":  Warn,
	"error": Error,
}

// Sink receives an already redacted, encoded JSON log line. Implementations
// must be safe for the logger's serialized writes.
type Sink interface {
	WriteLine(level Level, payload []byte) error
	Close() error
}

// Logger is safe for concurrent use by collectors, the WebSocket reader and
// scheduler goroutines.
type Logger struct {
	mu     sync.Mutex
	level  Level
	fields map[string]any
	stdout io.Writer
	stderr io.Writer
	sinks  []Sink
}

// New creates a logger at the requested level writing JSON lines to
// stdout/stderr.
func New(level string) *Logger {
	parsed, ok := levels[strings.ToLower(level)]
	if !ok {
		parsed = Info
	}
	return &Logger{level: parsed, stdout: os.Stdout, stderr: os.Stderr}
}

// NewWithSinks creates a logger with additional sinks attached.
func NewWithSinks(level string, sinks ...Sink) *Logger {
	logger := New(level)
	for _, sink := range sinks {
		if sink != nil {
			logger.sinks = append(logger.sinks, sink)
		}
	}
	return logger
}

// SetLevel changes the threshold.
func (logger *Logger) SetLevel(level string) {
	if parsed, ok := levels[strings.ToLower(level)]; ok {
		logger.mu.Lock()
		logger.level = parsed
		logger.mu.Unlock()
	}
}

// SetStreams overrides the stdout/stderr JSON streams (used to silence console
// output in service mode or redirect in tests).
func (logger *Logger) SetStreams(stdout, stderr io.Writer) {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if stdout != nil {
		logger.stdout = stdout
	}
	if stderr != nil {
		logger.stderr = stderr
	}
}

// AddSink attaches an additional sink.
func (logger *Logger) AddSink(sink Sink) {
	if sink == nil {
		return
	}
	logger.mu.Lock()
	logger.sinks = append(logger.sinks, sink)
	logger.mu.Unlock()
}

// Close closes all attached sinks. Streams are left open.
func (logger *Logger) Close() error {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	var firstErr error
	for _, sink := range logger.sinks {
		if err := sink.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	logger.sinks = nil
	return firstErr
}

func (logger *Logger) Debug(message string, fields map[string]any) {
	logger.write(Debug, "debug", message, fields)
}

func (logger *Logger) Info(message string, fields map[string]any) {
	logger.write(Info, "info", message, fields)
}

func (logger *Logger) Warn(message string, fields map[string]any) {
	logger.write(Warn, "warn", message, fields)
}

func (logger *Logger) Error(message string, fields map[string]any) {
	logger.write(Error, "error", message, fields)
}

func (logger *Logger) write(level Level, name, message string, fields map[string]any) {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if level < logger.level {
		return
	}
	line := make(map[string]any, len(fields)+4)
	line["time"] = time.Now().UTC().Format(time.RFC3339Nano)
	line["level"] = name
	line["component"] = "agent"
	line["message"] = message
	for key, value := range fields {
		if isSensitiveKey(key) {
			line[key] = "[REDACTED]"
			continue
		}
		line[key] = redactValue(normalize(value))
	}
	payload, err := json.Marshal(line)
	if err != nil {
		payload = []byte(fmt.Sprintf(`{"time":%q,"level":%q,"component":"agent","message":%q}`, line["time"], name, message))
	}
	stream := logger.stdout
	if level >= Warn {
		stream = logger.stderr
	}
	if stream != nil {
		_, _ = stream.Write(append(payload, '\n'))
	}
	for _, sink := range logger.sinks {
		_ = sink.WriteLine(level, payload)
	}
}

func isSensitiveKey(key string) bool {
	lower := strings.ToLower(key)
	for _, marker := range []string{
		"token", "credential", "password", "passphrase", "secret",
		"authorization", "cookie", "privatekey", "api_key", "apikey",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func redactValue(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		redacted := make(map[string]any, len(typed))
		for key, nested := range typed {
			if isSensitiveKey(key) {
				redacted[key] = "[REDACTED]"
			} else {
				redacted[key] = redactValue(nested)
			}
		}
		return redacted
	case map[string]string:
		redacted := make(map[string]any, len(typed))
		for key, nested := range typed {
			if isSensitiveKey(key) {
				redacted[key] = "[REDACTED]"
			} else {
				redacted[key] = nested
			}
		}
		return redacted
	case []any:
		redacted := make([]any, len(typed))
		for index, nested := range typed {
			redacted[index] = redactValue(nested)
		}
		return redacted
	default:
		return typed
	}
}

func normalize(value any) any {
	if err, ok := value.(error); ok {
		return err.Error()
	}
	return value
}
