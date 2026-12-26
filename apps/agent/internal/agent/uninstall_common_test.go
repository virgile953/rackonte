package agent

import (
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestRemoteUninstallPermittedHonorsLocalRestriction(t *testing.T) {
	if !remoteUninstallPermitted(nil) {
		t.Fatal("nil config should be permitted")
	}
	cfg := config.Defaults()
	if !remoteUninstallPermitted(&cfg) {
		t.Fatal("default config should be permitted")
	}
	cfg.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	if remoteUninstallPermitted(&cfg) {
		t.Fatal("disableRemoteManagement must block remote uninstall")
	}
}

func TestAgentCapabilitiesIncludePlatformSpecificMarkers(t *testing.T) {
	cfg := config.Defaults()
	paths := uninstallPaths{}
	capabilities := agentCapabilities(&cfg, paths)
	joined := strings.Join(capabilities, ",")
	for _, required := range []string{
		"commands", "latency", "speedtest", "speedtest-fallback", "wol-relay",
		protocol.MonitoringConfigCapability,
	} {
		if !strings.Contains(joined, required) {
			t.Errorf("missing base capability %s in %v", required, capabilities)
		}
	}
	if strings.Contains(joined, "self-uninstall") {
		t.Errorf("self-uninstall must not be advertised without verified helper: %v", capabilities)
	}
	if platform.Name() == protocol.PlatformWindows && !strings.Contains(joined, protocol.CapabilityPlatformWindows) {
		t.Errorf("windows agent must advertise %s: %v", protocol.CapabilityPlatformWindows, capabilities)
	}
	if platform.Name() == protocol.PlatformLinux && strings.Contains(joined, protocol.CapabilityPlatformWindows) {
		t.Errorf("linux agent must not advertise %s: %v", protocol.CapabilityPlatformWindows, capabilities)
	}
}
