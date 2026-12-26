//go:build linux

package main

import (
	"fmt"
	"os"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func runServiceCommand(action string, extra []string, purge bool, configPath string) int {
	_ = extra
	_ = purge
	_ = configPath
	switch action {
	case "status":
		status, err := platform.QueryService(platform.ServiceName)
		if err != nil {
			fmt.Fprintf(os.Stderr, "service status unavailable: %v\n", err)
			return 1
		}
		fmt.Printf("%s: installed=%t state=%s", status.Name, status.Installed, status.State)
		if status.Detail != "" {
			fmt.Printf(" (%s)", status.Detail)
		}
		fmt.Println()
		if !status.Installed {
			return 1
		}
		return 0
	default:
		fmt.Fprintf(os.Stderr, "service %s is not implemented by the Linux agent CLI; use systemd (monitoring-agent.service) or deploy/scripts/uninstall-agent.sh.\n", action)
		return 1
	}
}
