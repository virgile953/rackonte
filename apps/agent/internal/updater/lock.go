package updater

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// ErrUpdateBusy is returned when another update is being staged or applied.
var ErrUpdateBusy = errors.New("another agent update is already in progress")

var processUpdateMu sync.Mutex

// AcquireUpdateLock takes an exclusive cross-process lock in the fixed state
// directory and an in-process mutex. The returned release function must be
// called exactly once (defer pattern).
func AcquireUpdateLock(paths Paths) (func(), error) {
	if err := ValidateUpdatePaths(paths); err != nil {
		return nil, err
	}
	lockPath := UpdateLockPath(paths)
	if err := rejectReparsePath(lockPath); err != nil {
		return nil, fmt.Errorf("update lock path rejected: %w", err)
	}
	stateDir := filepath.Dir(lockPath)
	if err := ensureProtectedDir(stateDir); err != nil {
		return nil, err
	}
	if !processUpdateMu.TryLock() {
		return nil, ErrUpdateBusy
	}
	releaseOS, err := acquireOSLock(lockPath)
	if err != nil {
		processUpdateMu.Unlock()
		if errors.Is(err, ErrUpdateBusy) {
			return nil, ErrUpdateBusy
		}
		return nil, fmt.Errorf("acquire update lock: %w", err)
	}
	var once sync.Once
	release := func() {
		once.Do(func() {
			releaseOS()
			processUpdateMu.Unlock()
		})
	}
	return release, nil
}

func ensureProtectedDir(path string) error {
	if err := rejectReparsePath(path); err != nil {
		return fmt.Errorf("protected directory rejected: %w", err)
	}
	if err := os.MkdirAll(path, 0o700); err != nil {
		return fmt.Errorf("prepare protected directory: %w", err)
	}
	if err := platformSecureMkdirAll(path); err != nil {
		return err
	}
	return rejectReparsePath(path)
}
