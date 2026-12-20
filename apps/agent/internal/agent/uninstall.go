package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

const (
	defaultUninstallHelperPath = "/usr/local/lib/rackonte-agent/uninstall-agent"
	defaultUninstallService    = "/etc/systemd/system/rackonte-agent-uninstall.service"
	defaultUninstallPathUnit   = "/etc/systemd/system/rackonte-agent-uninstall.path"
)

type uninstallPaths struct {
	Helper      string
	ServiceUnit string
	PathUnit    string
	Marker      string
}

func defaultUninstallPaths(cfg *config.Config) uninstallPaths {
	dataDir := ""
	if cfg != nil {
		dataDir = strings.TrimSpace(cfg.DataDir)
	}
	if dataDir == "" {
		dataDir = "/var/lib/monitoring-agent"
	}
	return uninstallPaths{
		Helper:      defaultUninstallHelperPath,
		ServiceUnit: defaultUninstallService,
		PathUnit:    defaultUninstallPathUnit,
		Marker:      filepath.Join(dataDir, "uninstall-request"),
	}
}

func remoteUninstallPermitted(cfg *config.Config) bool {
	return cfg == nil || cfg.LocalRestrictions == nil || !cfg.LocalRestrictions.DisableRemoteManagement
}

func (paths uninstallPaths) helperInstalled() bool {
	for _, file := range []string{paths.Helper, paths.ServiceUnit, paths.PathUnit} {
		info, err := os.Stat(file)
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	info, err := os.Stat(paths.Helper)
	if err != nil {
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}

func selfUninstallAvailable(cfg *config.Config, paths uninstallPaths) bool {
	return remoteUninstallPermitted(cfg) && paths.helperInstalled()
}

func agentCapabilities(cfg *config.Config, paths uninstallPaths) []string {
	capabilities := []string{
		"commands",
		"latency",
		"speedtest",
		"speedtest-fallback",
		"wol-relay",
		protocol.MonitoringConfigCapability,
	}
	if selfUninstallAvailable(cfg, paths) {
		capabilities = append(capabilities, "self-uninstall")
	}
	return capabilities
}

// requestSelfUninstall asks the root helper path unit to remove the agent from
// this host. The agent itself runs unprivileged and only writes a marker file.
func requestSelfUninstall(
	cfg *config.Config,
	paths uninstallPaths,
	requestID string,
	requestedBy string,
) error {
	if !remoteUninstallPermitted(cfg) {
		return fmt.Errorf("remote management is disabled by local configuration")
	}
	if !paths.helperInstalled() {
		return fmt.Errorf("self-uninstall helper is not installed on this host")
	}
	if strings.TrimSpace(paths.Marker) == "" {
		return fmt.Errorf("uninstall marker path is empty")
	}
	dir := filepath.Dir(paths.Marker)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("prepare uninstall marker directory: %w", err)
	}
	payload, err := json.Marshal(map[string]any{
		"requestId":   requestID,
		"requestedBy": requestedBy,
		"requestedAt": time.Now().UnixMilli(),
	})
	if err != nil {
		return err
	}
	payload = append(payload, '\n')
	temporary, err := os.CreateTemp(dir, ".uninstall-request-*")
	if err != nil {
		return fmt.Errorf("create uninstall marker: %w", err)
	}
	temporaryName := temporary.Name()
	cleanup := func() {
		_ = temporary.Close()
		_ = os.Remove(temporaryName)
	}
	if err := temporary.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := temporary.Write(payload); err != nil {
		cleanup()
		return err
	}
	if err := temporary.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := temporary.Close(); err != nil {
		_ = os.Remove(temporaryName)
		return err
	}
	_ = os.Remove(paths.Marker)
	if err := os.Rename(temporaryName, paths.Marker); err != nil {
		_ = os.Remove(temporaryName)
		return fmt.Errorf("write uninstall marker: %w", err)
	}
	return nil
}
