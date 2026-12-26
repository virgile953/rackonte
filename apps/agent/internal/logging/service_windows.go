//go:build windows

package logging

import (
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"golang.org/x/sys/windows/svc/eventlog"
)

const (
	eventIDInfo  = 100
	eventIDWarn  = 101
	eventIDError = 102
	eventMaxText = 30000
)

// EventLogSink writes redacted log lines to the Windows Application event log
// under the agent service source name.
type EventLogSink struct {
	mu   sync.Mutex
	log  *eventlog.Log
	name string
}

// NewEventLogSink opens the registered Windows event source. The installer
// registers the source with eventlog.InstallAsEventCreate.
func NewEventLogSink(source string) (Sink, error) {
	if strings.TrimSpace(source) == "" {
		return nil, fmt.Errorf("event log source is empty")
	}
	log, err := eventlog.Open(source)
	if err != nil {
		return nil, fmt.Errorf("open Windows event log source %q: %w", source, err)
	}
	return &EventLogSink{log: log, name: source}, nil
}

// WriteLine implements Sink. It formats a compact single-line event message
// from the already-redacted JSON payload.
func (sink *EventLogSink) WriteLine(level Level, payload []byte) error {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if sink.log == nil {
		return nil
	}
	message := formatEventMessage(payload)
	if len(message) > eventMaxText {
		message = message[:eventMaxText] + "...[truncated]"
	}
	switch level {
	case Error:
		return sink.log.Error(eventIDError, message)
	case Warn:
		return sink.log.Warning(eventIDWarn, message)
	default:
		return sink.log.Info(eventIDInfo, message)
	}
}

// Close implements Sink.
func (sink *EventLogSink) Close() error {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if sink.log == nil {
		return nil
	}
	err := sink.log.Close()
	sink.log = nil
	return err
}

// NewServiceLogger builds the Windows service logger: redacted JSON lines to a
// protected rotating file in logDir and the Windows Application event log. The
// console streams are silenced because services have no interactive console.
func NewServiceLogger(level string, logDir string) (*Logger, error) {
	if strings.TrimSpace(logDir) == "" {
		logDir = platform.LogDir()
	}
	fileSink, err := NewRotatingFileSink(
		filepath.Join(logDir, "agent.log"),
		DefaultFileSinkMaxBytes,
		DefaultFileSinkMaxFiles,
	)
	if err != nil {
		return nil, err
	}
	logger := NewWithSinks(level, fileSink)
	logger.SetStreams(io.Discard, io.Discard)
	eventSink, eventErr := NewEventLogSink(platform.EventLogSource)
	if eventErr == nil {
		logger.AddSink(eventSink)
	} else {
		logger.Warn("windows event log unavailable", map[string]any{"error": eventErr.Error()})
	}
	return logger, nil
}
