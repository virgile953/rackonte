//go:build !windows

package updater

import (
	"context"
	"time"
)

func defaultStopAgentService(string, time.Duration) error { return ErrUnsupported }

func defaultStartAgentService(string, time.Duration) error { return ErrUnsupported }

func defaultAgentServiceRunning(string) (bool, error) { return false, ErrUnsupported }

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
			detected, err := defaultInstalledVersion(installedBinary)
			if err != nil {
				return err
			}
			if detected != version {
				return ErrUnsupported
			}
			return nil
		},
	}
}
