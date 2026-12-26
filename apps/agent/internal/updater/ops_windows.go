//go:build windows

package updater

import (
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/eventlog"
	"golang.org/x/sys/windows/svc/mgr"
)

func defaultOperations() Operations {
	return Operations{
		ServiceExists:  windowsServiceExists,
		StopService:    windowsStopService,
		DeleteService:  windowsDeleteService,
		RemoveEventLog: windowsRemoveEventLog,
		RemoveFile:     removeLockedFile,
		RemoveDir:      removeDirWithRetry,
		LoadConfig: func(path string) (config.Config, error) {
			if _, err := os.Stat(path); err != nil {
				return config.Config{}, err
			}
			return config.Load(path)
		},
		LaunchRemoteUninstallHelper: LaunchRemoteUninstallHelper,
	}
}

func windowsServiceExists(name string) bool {
	manager, err := mgr.Connect()
	if err != nil {
		return false
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return false
	}
	_ = service.Close()
	return true
}

func windowsStopService(name string, timeout time.Duration) error {
	if timeout <= 0 {
		timeout = DefaultStopTimeout
	}
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return nil
		}
		return err
	}
	defer service.Close()
	status, err := service.Query()
	if err != nil {
		return err
	}
	if svc.State(status.State) == svc.Stopped {
		return nil
	}
	if svc.State(status.State) != svc.StopPending {
		if _, err := service.Control(svc.Stop); err != nil &&
			!errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) &&
			!errors.Is(err, windows.ERROR_SERVICE_CANNOT_ACCEPT_CTRL) {
			return err
		}
	}
	deadline := time.Now().Add(timeout)
	for {
		status, err = service.Query()
		if err != nil {
			if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
				return nil
			}
			return err
		}
		if svc.State(status.State) == svc.Stopped {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not stop within %s", name, timeout)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func windowsDeleteService(name string) error {
	manager, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect to service manager: %w", err)
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return nil
		}
		return err
	}
	defer service.Close()
	if err := service.Delete(); err != nil &&
		!errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
		return err
	}
	return nil
}

func windowsRemoveEventLog(source string) error {
	if err := eventlog.Remove(source); err != nil {
		// Missing source or access errors should not block uninstall.
		return nil
	}
	return nil
}

func retryableRemoveError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION) ||
		errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_BUSY) ||
		errors.Is(err, windows.ERROR_DIR_NOT_EMPTY)
}

// removeLockedFile deletes path with bounded retries for transient sharing /
// scanner / service-shutdown locks. It intentionally never schedules the fixed
// path for deletion at reboot: a pending delete on the installed path would
// remove a freshly reinstalled binary after the next reboot. Only explicitly
// validated temporary uninstall helper copies are scheduled on reboot.
func removeLockedFile(path string) error {
	var lastErr error
	for attempt := 0; attempt < 20; attempt++ {
		err := os.Remove(path)
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		lastErr = err
		if !retryableRemoveError(err) {
			return err
		}
		time.Sleep(150 * time.Millisecond)
	}
	return fmt.Errorf("delete locked file %s: %w", path, lastErr)
}

// removeDirWithRetry removes a fixed directory tree without following reparse
// points, retrying transient child-link or open-handle errors while a just
// stopped service finishes releasing its log/state handles.
func removeDirWithRetry(path string) error {
	var lastErr error
	for attempt := 0; attempt < 20; attempt++ {
		err := safeRemoveAll(path)
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		lastErr = err
		if !retryableRemoveError(err) {
			return err
		}
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("remove directory %s: %w", path, lastErr)
}
