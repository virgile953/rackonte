//go:build windows

package updater

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func defaultStopAgentService(name string, timeout time.Duration) error {
	return windowsStopService(name, timeout)
}

func defaultStartAgentService(name string, timeout time.Duration) error {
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
			return fmt.Errorf("service %s is not installed", name)
		}
		return err
	}
	defer service.Close()
	status, err := service.Query()
	if err != nil {
		return err
	}
	state := svc.State(status.State)
	if state == svc.Running {
		return nil
	}
	if state != svc.StartPending {
		if err := service.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
			return fmt.Errorf("start service %s: %w", name, err)
		}
	}
	deadline := time.Now().Add(timeout)
	for {
		status, err := service.Query()
		if err != nil {
			return err
		}
		state = svc.State(status.State)
		if state == svc.Running {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("service %s did not reach running state", name)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func defaultAgentServiceRunning(name string) (bool, error) {
	status, err := platform.QueryService(name)
	if err != nil {
		return false, err
	}
	if !status.Installed {
		return false, fmt.Errorf("agent service is not installed")
	}
	return status.State == "running", nil
}

func defaultUpdateOps() UpdateOps {
	return UpdateOps{
		Now:              time.Now,
		FreeDiskBytes:    FreeDiskBytes,
		LoadConfig:       loadLocalConfig,
		StopService:      defaultStopAgentService,
		StartService:     defaultStartAgentService,
		ServiceRunning:   defaultAgentServiceRunning,
		InstalledVersion: defaultInstalledVersion,
		ReplaceBinary:    defaultReplaceBinary,
		CopyFile:         defaultCopyFile,
		RemoveFile:       removeFixedFile,
		VerifyLocal: func(ctx context.Context, installedBinary, version string) error {
			running, err := defaultAgentServiceRunning(platform.ServiceName)
			if err != nil {
				return err
			}
			if !running {
				return fmt.Errorf("agent service is not running")
			}
			detected, err := defaultInstalledVersion(installedBinary)
			if err != nil {
				return err
			}
			if detected != version {
				return fmt.Errorf("installed agent version %s does not match expected %s", detected, version)
			}
			return nil
		},
	}
}
