//go:build windows

package updater

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func TestParseServiceExecutable(t *testing.T) {
	cases := map[string]string{
		`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json" run`: `C:\Program Files\Rackonte\Agent\monitoring-agent.exe`,
		`C:\Rackonte\monitoring-agent.exe --config C:\agent.json updater`:                                                `C:\Rackonte\monitoring-agent.exe`,
		`"C:\Path With Spaces\agent.exe"`: `C:\Path With Spaces\agent.exe`,
		``:                                ``,
	}
	for input, want := range cases {
		if got := parseServiceExecutable(input); got != want {
			t.Errorf("parseServiceExecutable(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestDefaultPathsUseFixedWindowsLocations(t *testing.T) {
	paths := DefaultPaths()
	if err := paths.Validate(); err != nil {
		t.Fatalf("Validate: %v", err)
	}
	if paths.UninstallMarker != platform.UninstallRequestPath() {
		t.Fatalf("uninstall marker = %q, want %q", paths.UninstallMarker, platform.UninstallRequestPath())
	}
	if !strings.HasSuffix(strings.ToLower(paths.ConfigPath), `\rackonte\agent\agent.json`) {
		t.Fatalf("config path = %q", paths.ConfigPath)
	}
	if !strings.HasSuffix(strings.ToLower(paths.InstallBinary), `\rackonte\agent\monitoring-agent.exe`) {
		t.Fatalf("binary path = %q", paths.InstallBinary)
	}
	if filepath.Base(paths.UpdateRequest) != "update-request.json" || filepath.Base(paths.UpdateState) != "update-state.json" {
		t.Fatalf("unexpected update paths: %+v", paths)
	}
}
