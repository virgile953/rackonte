//go:build windows

package main

import (
	"fmt"
	"io"
	"os"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
	"golang.org/x/sys/windows/svc"
)

// platformServiceEntry handles processes started by the Windows Service
// Control Manager. Both services use the same installed executable with an
// explicit `run` (agent) or `updater` (helper) argument.
func platformServiceEntry(args []string) (bool, int) {
	if present, valid := internalRemoteUninstallRequest(args); present {
		if !valid {
			fmt.Fprintln(os.Stderr, "Rackonte Agent: internal remote uninstall helper accepts no arguments")
			return true, 2
		}
		return true, updater.RunRemoteUninstallHelperCLI()
	}
	isService, err := svc.IsWindowsService()
	if err != nil || !isService {
		return false, 0
	}
	mode := "agent"
	for _, arg := range args {
		if arg == "updater" {
			mode = "updater"
		}
	}
	path, err := config.PathFromArgs(args)
	if err != nil {
		return true, 1
	}
	level := "info"
	if cfg, loadErr := config.Load(path); loadErr == nil {
		level = cfg.LogLevel
	}
	logger, logErr := logging.NewServiceLogger(level, platform.LogDir())
	if logErr != nil {
		logger = logging.New(level)
		logger.SetStreams(io.Discard, io.Discard)
		if sink, sinkErr := logging.NewEventLogSink(platform.EventLogSource); sinkErr == nil {
			logger.AddSink(sink)
		}
		logger.Error("service file logging unavailable; using fallback", map[string]any{"error": logErr.Error()})
	}
	defer logger.Close()
	if mode == "updater" {
		if err := updater.RunHelperWindowsServiceWithConfig(logger, path); err != nil {
			logger.Error("updater helper service failed", map[string]any{"error": err.Error()})
			return true, 1
		}
		return true, 0
	}
	return true, runAgentWindowsService(path, logger)
}
