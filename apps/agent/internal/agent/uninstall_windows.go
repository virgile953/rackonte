//go:build windows

package agent

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
)

// Injectable seams for Windows tests and capability verification.
var (
	windowsHelperInstalled   = updater.HelperOperational
	fixedUninstallMarker     = platform.UninstallRequestPath
	verifyProtectedMarkerDir = platform.VerifyProtectedDir
)

func defaultUninstallPaths(_ *config.Config) uninstallPaths {
	return uninstallPaths{
		Helper: platform.HelperServiceName,
		Marker: fixedUninstallMarker(),
	}
}

func (paths uninstallPaths) helperInstalled() bool {
	if strings.TrimSpace(paths.Marker) == "" {
		return false
	}
	if !strings.EqualFold(filepath.Clean(paths.Marker), filepath.Clean(fixedUninstallMarker())) {
		return false
	}
	if ok, _ := windowsHelperInstalled(); !ok {
		return false
	}
	if err := verifyProtectedMarkerDir(filepath.Dir(paths.Marker)); err != nil {
		return false
	}
	return true
}

func validateUninstallMarkerPath(paths uninstallPaths) error {
	fixed := filepath.Clean(fixedUninstallMarker())
	marker := filepath.Clean(paths.Marker)
	if !strings.EqualFold(marker, fixed) {
		return fmt.Errorf("uninstall marker must use fixed path %s", fixed)
	}
	if base := filepath.Base(marker); base != platform.UninstallRequestFileName {
		return fmt.Errorf("unexpected uninstall marker file name %q", base)
	}
	if err := platform.RejectReparsePoints(marker); err != nil {
		return err
	}
	return nil
}
