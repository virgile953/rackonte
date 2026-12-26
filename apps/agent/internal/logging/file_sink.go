package logging

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// DefaultFileSinkMaxBytes and DefaultFileSinkMaxFiles bound service log disk
// usage: 5 MiB per file, 3 archived files plus the active file (~20 MiB max).
const (
	DefaultFileSinkMaxBytes int64 = 5 * 1024 * 1024
	DefaultFileSinkMaxFiles       = 3
)

// RotatingFileSink appends JSON lines to a protected log file and rotates it
// deterministically when a size bound is reached. Rotation keeps at most
// maxFiles archived copies plus the active file.
type RotatingFileSink struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	maxFiles int
	file     *os.File
	size     int64
	closed   bool
}

// NewRotatingFileSink prepares the log directory with protected permissions
// and opens path for append. Existing oversized files are rotated on startup.
func NewRotatingFileSink(path string, maxBytes int64, maxFiles int) (*RotatingFileSink, error) {
	if path == "" {
		return nil, fmt.Errorf("log file path is empty")
	}
	if maxBytes <= 0 {
		maxBytes = DefaultFileSinkMaxBytes
	}
	if maxFiles <= 0 {
		maxFiles = DefaultFileSinkMaxFiles
	}
	if maxFiles > 10 {
		maxFiles = 10
	}
	dir := filepath.Dir(path)
	if err := platform.SecureMkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create log directory: %w", err)
	}
	sink := &RotatingFileSink{path: path, maxBytes: maxBytes, maxFiles: maxFiles}
	if info, err := os.Stat(path); err == nil && info.Size() >= maxBytes {
		if err := sink.rotateLocked(); err != nil {
			return nil, err
		}
	}
	// rotateLocked reopens the new active file; avoid opening a second handle
	// (and leaking the first) after startup rotation.
	if sink.file == nil {
		if err := sink.openLocked(); err != nil {
			return nil, err
		}
	}
	return sink, nil
}

func (sink *RotatingFileSink) openLocked() error {
	file, err := os.OpenFile(sink.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("open log file: %w", err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return err
	}
	sink.file = file
	sink.size = info.Size()
	return nil
}

func (sink *RotatingFileSink) rotateLocked() error {
	if sink.file != nil {
		_ = sink.file.Sync()
		_ = sink.file.Close()
		sink.file = nil
	}
	oldest := fmt.Sprintf("%s.%d", sink.path, sink.maxFiles)
	_ = os.Remove(oldest)
	for index := sink.maxFiles - 1; index >= 1; index-- {
		source := fmt.Sprintf("%s.%d", sink.path, index)
		destination := fmt.Sprintf("%s.%d", sink.path, index+1)
		_ = os.Remove(destination)
		if _, err := os.Stat(source); err == nil {
			if err := os.Rename(source, destination); err != nil {
				return fmt.Errorf("rotate log file: %w", err)
			}
		}
	}
	backup := sink.path + ".1"
	_ = os.Remove(backup)
	if _, err := os.Stat(sink.path); err == nil {
		if err := os.Rename(sink.path, backup); err != nil {
			return fmt.Errorf("rotate active log file: %w", err)
		}
	}
	sink.size = 0
	return sink.openLocked()
}

// WriteLine implements Sink.
func (sink *RotatingFileSink) WriteLine(_ Level, payload []byte) error {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if sink.closed {
		return fmt.Errorf("log sink is closed")
	}
	if sink.file == nil {
		if err := sink.openLocked(); err != nil {
			return err
		}
	}
	line := append(append([]byte{}, payload...), '\n')
	if sink.maxBytes > 0 && sink.size > 0 && sink.size+int64(len(line)) > sink.maxBytes {
		if err := sink.rotateLocked(); err != nil {
			return err
		}
	}
	written, err := sink.file.Write(line)
	if err != nil {
		return err
	}
	sink.size += int64(written)
	return nil
}

// Close implements Sink.
func (sink *RotatingFileSink) Close() error {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if sink.closed {
		return nil
	}
	sink.closed = true
	if sink.file == nil {
		return nil
	}
	_ = sink.file.Sync()
	err := sink.file.Close()
	sink.file = nil
	return err
}
