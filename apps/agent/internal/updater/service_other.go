//go:build !windows

package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
)

func defaultOperations() Operations {
	return Operations{
		ServiceExists:  func(string) bool { return false },
		StopService:    func(string, time.Duration) error { return ErrUnsupported },
		DeleteService:  func(string) error { return ErrUnsupported },
		RemoveEventLog: func(string) error { return nil },
		RemoveFile: func(path string) error {
			if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			return nil
		},
		RemoveDir: removeDirBestEffort,
		LoadConfig: func(path string) (config.Config, error) {
			if _, err := os.Stat(path); err != nil {
				return config.Config{}, err
			}
			return config.Load(path)
		},
	}
}

// HelperInstalled reports whether the privileged helper service is installed
// and operational. The helper service is a Windows-native service; on other
// platforms the Linux systemd path unit is verified by internal/agent.
func HelperInstalled() bool { return false }

// HelperOperational returns a human-readable reason describing helper status.
func HelperOperational() (bool, string) {
	return false, "privileged helper service is only available on Windows"
}

// RunHelperWindowsService is Windows-only.
func RunHelperWindowsService(logger *logging.Logger) error {
	return fmt.Errorf("%w: helper service requires Windows", ErrUnsupported)
}

// RunHelperWindowsServiceWithConfig is Windows-only.
func RunHelperWindowsServiceWithConfig(logger *logging.Logger, configPath string) error {
	return fmt.Errorf("%w: helper service requires Windows", ErrUnsupported)
}

// RunHelperForeground runs the helper polling loop until ctx is canceled. It
// is available on all platforms for diagnostics and tests.
func RunHelperForeground(ctx context.Context, logger *logging.Logger) error {
	return NewDefaultService(logger).Run(ctx)
}
