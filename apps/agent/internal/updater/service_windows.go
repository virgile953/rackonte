//go:build windows

package updater

import (
	"context"
	"fmt"
	"path/filepath"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"golang.org/x/sys/windows/svc"
)

type helperHandler struct {
	service *Service
	logger  *logging.Logger
}

func (handler *helperHandler) Execute(args []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	if handler.logger == nil {
		handler.logger = logging.New("info")
	}
	if handler.service == nil {
		handler.service = NewDefaultService(handler.logger)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- handler.service.Run(ctx)
	}()
	changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				changes <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending}
				cancel()
				select {
				case err := <-done:
					if err != nil {
						handler.logger.Error("helper service stopped with error", map[string]any{"error": err.Error()})
					}
				case <-time.After(30 * time.Second):
					handler.logger.Warn("helper service stop timed out", nil)
				}
				return false, 0
			}
		case err := <-done:
			if err != nil {
				handler.logger.Error("helper service stopped with error", map[string]any{"error": err.Error()})
				return false, 1
			}
			return false, 0
		}
	}
}

// RunHelperWindowsService runs the updater/uninstall helper as the native
// Windows service RackonteAgentUpdater. The caller must already be inside a
// service control dispatcher context (svc.IsWindowsService() == true).
func RunHelperWindowsService(logger *logging.Logger) error {
	return RunHelperWindowsServiceWithConfig(logger, "")
}

// RunHelperWindowsServiceWithConfig runs the helper against the configured
// local agent.json so local policy (including disableRemoteManagement) is
// enforced for custom config paths too.
func RunHelperWindowsServiceWithConfig(logger *logging.Logger, configPath string) error {
	if logger == nil {
		logger = logging.New("info")
	}
	service := NewDefaultServiceWithConfig(logger, configPath)
	if err := service.Paths.Validate(); err != nil {
		return fmt.Errorf("helper paths invalid: %w", err)
	}
	if err := platform.VerifyProtectedDir(filepath.Dir(service.Paths.ConfigPath)); err != nil {
		return fmt.Errorf("helper config directory is not protected: %w", err)
	}
	if err := platform.RejectReparsePoints(service.Paths.ConfigPath); err != nil {
		return fmt.Errorf("helper config path rejected: %w", err)
	}
	handler := &helperHandler{service: service, logger: logger}
	return svc.Run(platform.HelperServiceName, handler)
}
