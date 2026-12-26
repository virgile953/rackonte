//go:build !windows

package logging

import "fmt"

// NewEventLogSink is only available on Windows. On other platforms it returns
// an explicit unsupported error.
func NewEventLogSink(source string) (Sink, error) {
	return nil, fmt.Errorf("Windows Event Log is unavailable on this platform")
}

// NewServiceLogger returns a foreground logger on non-Windows platforms; the
// Linux agent logs to stdout/stderr captured by the systemd journal.
func NewServiceLogger(level string, logDir string) (*Logger, error) {
	return New(level), nil
}
