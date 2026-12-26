//go:build windows

package updater

import (
	"errors"
	"fmt"
	"os"
	"strings"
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
		RemoveDir:      os.RemoveAll,
		LoadConfig: func(path string) (config.Config, error) {
			if _, err := os.Stat(path); err != nil {
				return config.Config{}, err
			}
			return config.Load(path)
		},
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

// removeLockedFile deletes path. If the file is a running executable that
// cannot be deleted now, it schedules deletion on next reboot with
// MoveFileEx(MOVEFILE_DELAY_UNTIL_REBOOT).
func removeLockedFile(path string) error {
	if err := os.Remove(path); err == nil {
		return nil
	} else if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	from, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(from, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT); err != nil {
		return fmt.Errorf("delete locked file %s or schedule it for reboot: %w", path, err)
	}
	return nil
}

// parseServiceExecutable extracts the executable path from a Windows service
// BinaryPathName, handling quoted paths with spaces.
func parseServiceExecutable(binaryPath string) string {
	trimmed := strings.TrimSpace(binaryPath)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, `"`) {
		if end := strings.Index(trimmed[1:], `"`); end >= 0 {
			return trimmed[1 : 1+end]
		}
		return strings.Trim(trimmed, `"`)
	}
	// Unquoted path: split at the first space that starts an argument. Service
	// paths created by mgr.CreateService quote paths containing spaces, so the
	// first token is the binary.
	if index := strings.IndexAny(trimmed, " \t"); index >= 0 {
		return trimmed[:index]
	}
	return trimmed
}
