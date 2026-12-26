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
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return false, "helper paths invalid: " + err.Error()
	}
	for _, label := range []struct {
		name string
		path string
	}{
		{"uninstall marker directory", filepath.Dir(paths.UninstallMarker)},
		{"update directory", paths.UpdateDir},
		{"update state directory", filepath.Dir(paths.UpdateState)},
		{"install directory", platform.InstallDir()},
	} {
		if err := platform.VerifyProtectedDir(label.path); err != nil {
			return false, label.name + " is not protected: " + err.Error()
		}
	}
	if err := platform.RejectReparsePoints(paths.UninstallMarker); err != nil {
		return false, "uninstall marker path rejected: " + err.Error()
	}
	if info, statErr := os.Lstat(HelperStateDir(paths)); statErr == nil {
		if !info.IsDir() {
			return false, "helper state path is not a directory"
		}
		if err := platform.VerifyProtectedDir(HelperStateDir(paths)); err != nil {
			return false, "helper state directory is not protected: " + err.Error()
		}
	} else if !os.IsNotExist(statErr) {
		return false, "helper state directory cannot be inspected: " + statErr.Error()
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
	account := strings.TrimSpace(status.Account)
	if !strings.EqualFold(account, platform.HelperServiceAccountName) && !strings.EqualFold(account, `NT AUTHORITY\SYSTEM`) {
		return false, "helper service account is not LocalSystem: " + account
	}
	configPath, commandErr := validateHelperServiceCommand(status.Binary, platform.InstallBinaryPath())
	if commandErr != nil {
		return false, commandErr.Error()
	}
	executable := parseServiceExecutable(status.Binary)
	info, err := os.Stat(executable)
	if err != nil {
		return false, "helper service binary is missing: " + err.Error()
	}
	if !info.Mode().IsRegular() || strings.HasSuffix(executable, `\`) {
		return false, "helper service binary is not a regular file"
	}
	if err := platform.RejectReparsePoints(executable); err != nil {
		return false, "helper service binary path rejected: " + err.Error()
	}
	if err := platform.VerifyProtectedFile(executable); err != nil {
		return false, "helper service binary permissions are not secure: " + err.Error()
	}
	if err := platform.RejectReparsePoints(configPath); err != nil {
		return false, "helper config path rejected: " + err.Error()
	}
	if err := platform.VerifyProtectedDir(filepath.Dir(configPath)); err != nil {
		return false, "helper config directory is not protected: " + err.Error()
	}
	if err := platform.VerifyProtectedFile(configPath); err != nil {
		return false, "helper config file permissions are not secure: " + err.Error()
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
