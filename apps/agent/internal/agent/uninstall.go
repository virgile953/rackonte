package agent

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// uninstallPaths carries the platform-specific helper/marker locations. Linux
// uses the root systemd path unit and helper script; Windows uses the
// RackonteAgentUpdater service and the fixed protected marker path.
type uninstallPaths struct {
	Helper      string
	ServiceUnit string
	PathUnit    string
	Marker      string
}

func remoteUninstallPermitted(cfg *config.Config) bool {
	return cfg == nil || cfg.LocalRestrictions == nil || !cfg.LocalRestrictions.DisableRemoteManagement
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
	if platform.Name() == protocol.PlatformWindows {
		capabilities = append(capabilities, protocol.CapabilityPlatformWindows)
	}
	// agent_update.v1 is only advertised when the privileged helper is
	// installed/operational, local policy permits remote management, the host
	// mechanism is supported and trusted release keys are available. The
	// commands capability above is always required in addition.
	if len(capabilities) > 0 && capabilities[0] == "commands" {
		if ok, _ := agentUpdateOperational(cfg); ok {
			capabilities = append(capabilities, protocol.CapabilityAgentUpdateV1)
		}
	}
	if selfUninstallAvailable(cfg, paths) {
		capabilities = append(capabilities, "self-uninstall")
	}
	return capabilities
}

// requestSelfUninstall asks the privileged helper service/path unit to remove
// the agent from this host. The agent itself runs unprivileged and only writes
// a marker file at the fixed location.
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
	if err := validateUninstallMarkerPath(paths); err != nil {
		return err
	}
	if strings.TrimSpace(paths.Marker) == "" {
		return fmt.Errorf("uninstall marker path is empty")
	}
	dir := filepath.Dir(paths.Marker)
	if err := platform.SecureMkdirAll(dir, 0o750); err != nil {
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
	if err := platform.SecureWriteFileAtomic(paths.Marker, payload, 0o600); err != nil {
		return fmt.Errorf("write uninstall marker: %w", err)
	}
	return nil
}
