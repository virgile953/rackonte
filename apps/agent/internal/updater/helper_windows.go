//go:build windows

package updater

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

// HelperInstalled reports whether the privileged helper service is installed
// and operational: the RackonteAgentUpdater service exists, is not disabled,
// points at an existing executable and the fixed marker directory is protected
// against reparse-point redirection and broad access.
func HelperInstalled() bool {
	operational, _ := HelperOperational()
	return operational
}

// HelperOperational returns a human-readable reason for the helper status.
func HelperOperational() (bool, string) {
	paths := DefaultPaths()
	if err := paths.Validate(); err != nil {
		return false, "helper paths invalid: " + err.Error()
	}
	markerDir := filepath.Dir(paths.UninstallMarker)
	if err := platform.VerifyProtectedDir(markerDir); err != nil {
		return false, "uninstall marker directory is not protected: " + err.Error()
	}
	if err := platform.RejectReparsePoints(paths.UninstallMarker); err != nil {
		return false, "uninstall marker path rejected: " + err.Error()
	}
	status, err := platform.QueryService(platform.HelperServiceName)
	if err != nil {
		return false, "query helper service: " + err.Error()
	}
	if !status.Installed {
		return false, "helper service is not installed"
	}
	if status.StartType == "disabled" {
		return false, "helper service is disabled"
	}
	if status.State != "running" {
		return false, "helper service is not running (state: " + status.State + ")"
	}
	executable := parseServiceExecutable(status.Binary)
	if executable == "" {
		return false, "helper service binary path is empty"
	}
	if !strings.EqualFold(filepath.Clean(executable), filepath.Clean(platform.InstallBinaryPath())) {
		return false, "helper service binary path does not match the installed agent"
	}
	info, err := os.Stat(executable)
	if err != nil {
		return false, "helper service binary is missing: " + err.Error()
	}
	if !info.Mode().IsRegular() || strings.HasSuffix(executable, `\`) {
		return false, "helper service binary is not a regular file"
	}
	if err := platform.VerifyProtectedFile(executable); err != nil {
		return false, "helper service binary permissions are not secure: " + err.Error()
	}
	if err := platform.VerifyProtectedDir(platform.InstallDir()); err != nil {
		return false, "install directory permissions are not secure: " + err.Error()
	}
	return true, "helper service is installed and running"
}

// EnsureHelper is used by doctor/tests to get a detailed error.
func EnsureHelperOperational() error {
	if ok, detail := HelperOperational(); !ok {
		return fmt.Errorf("%s", detail)
	}
	return nil
}
