//go:build linux

package config

import (
	"path/filepath"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func TestLinuxDefaultsRemainByteCompatible(t *testing.T) {
	if DefaultPath != "/etc/monitoring-agent/agent.json" {
		t.Fatalf("DefaultPath = %q", DefaultPath)
	}
	if platform.DefaultConfigPath() != "/etc/monitoring-agent/agent.json" {
		t.Fatalf("platform DefaultConfigPath = %q", platform.DefaultConfigPath())
	}
	if platform.DefaultDataDir() != "/var/lib/monitoring-agent" {
		t.Fatalf("platform DefaultDataDir = %q", platform.DefaultDataDir())
	}
	if Defaults().DataDir != "/var/lib/monitoring-agent" {
		t.Fatalf("Defaults().DataDir = %q", Defaults().DataDir)
	}
	if platform.InstallDir() != "/usr/local/bin" || platform.ExecutableName() != "monitoring-agent" {
		t.Fatalf("install paths changed: %q %q", platform.InstallDir(), platform.ExecutableName())
	}
	if filepath.Base(platform.UninstallRequestPath()) != "uninstall-request" {
		t.Fatalf("uninstall marker name changed: %q", platform.UninstallRequestPath())
	}
	if len(platform.SupportedCollectors()) != 13 {
		t.Fatalf("linux supported collectors = %v", platform.SupportedCollectors())
	}
}
