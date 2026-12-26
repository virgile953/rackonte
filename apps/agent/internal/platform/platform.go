// Package platform contains the build-tagged operating system layer for the
// Rackonte agent: default paths, service identity constants, child-process
// attributes and secure file/directory helpers.
//
// Linux paths and permissions match the historical agent byte-for-byte.
// Windows defaults use protected ProgramData/ProgramFiles locations and
// restricted DACLs so local config, credentials and helper markers are never
// readable by unprivileged users.
package platform

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// Service identity constants shared by the CLI, service manager and helper.
const (
	ServiceName                = "RackonteAgent"
	ServiceDisplayName         = "Rackonte Agent"
	ServiceDescription         = "Rackonte infrastructure monitoring agent"
	HelperServiceName          = "RackonteAgentUpdater"
	HelperServiceDisplayName   = "Rackonte Agent Updater"
	HelperServiceDescription   = "Rackonte Agent privileged update and uninstall helper"
	ServiceAccountName         = `NT SERVICE\RackonteAgent`
	HelperServiceAccountName   = "LocalSystem"
	EventLogSource             = ServiceName
	UpdateRequestFileName      = "update-request.json"
	UpdateStateFileName        = "update-state.json"
	UninstallRequestFileName   = "uninstall-request"
	ConfigFileName             = "agent.json"
	TrustedReleaseKeysFileName = "trusted-release-keys.pem"
	RemoteManagementCapability = "monitoring_config.v1"
)

// OSInfo describes the host operating system without secrets.
type HostInfo struct {
	Platform string `json:"platform"`
	OS       string `json:"os"`
	Version  string `json:"version,omitempty"`
	Kernel   string `json:"kernel,omitempty"`
	Arch     string `json:"arch"`
	Build    string `json:"build,omitempty"`
}

// ServiceStatus is a cross-platform snapshot of one installed service.
type ServiceStatus struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName,omitempty"`
	Installed   bool   `json:"installed"`
	State       string `json:"state"`
	StartType   string `json:"startType,omitempty"`
	Account     string `json:"account,omitempty"`
	Binary      string `json:"binary,omitempty"`
	Detail      string `json:"detail,omitempty"`
}

// Name returns the canonical platform name ("linux" or "windows").
func Name() string {
	switch runtime.GOOS {
	case "windows":
		return "windows"
	case "linux":
		return "linux"
	default:
		return runtime.GOOS
	}
}

// NormalizedArch returns the architecture label used by the protocol.
func NormalizedArch() string {
	switch runtime.GOARCH {
	case "amd64":
		return "x86_64"
	case "arm64":
		return "aarch64"
	default:
		return runtime.GOARCH
	}
}

// InstallBinaryPath returns the installed agent executable path.
func InstallBinaryPath() string {
	return filepath.Join(InstallDir(), ExecutableName())
}

// IsWithin reports whether path is lexically inside base (both cleaned). It is
// used by the privileged helper to reject paths outside its fixed locations.
func IsWithin(base, path string) bool {
	baseClean := filepath.Clean(base)
	pathClean := filepath.Clean(path)
	if baseClean == pathClean {
		return true
	}
	rel, err := filepath.Rel(baseClean, pathClean)
	if err != nil {
		return false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return !filepath.IsAbs(rel)
}

// SingleFileName rejects path components and traversal. Helper and update
// files are addressed by fixed basenames inside fixed directories.
func SingleFileName(name string) error {
	if name == "" || name == "." || name == ".." {
		return fmt.Errorf("invalid file name %q", name)
	}
	if strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("file name %q must not contain path separators", name)
	}
	if strings.ContainsRune(name, 0) {
		return fmt.Errorf("file name contains NUL")
	}
	if filepath.Base(name) != name {
		return fmt.Errorf("file name %q must be a single path component", name)
	}
	return nil
}

// validateProtectedTarget rejects malformed paths before any filesystem
// operation. Callers pass absolute paths in production.
func validateProtectedTarget(path string, requireFile bool) error {
	if strings.TrimSpace(path) == "" {
		return fmt.Errorf("path is empty")
	}
	if strings.ContainsRune(path, 0) {
		return fmt.Errorf("path contains NUL")
	}
	if requireFile {
		clean := filepath.Clean(path)
		base := filepath.Base(clean)
		if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
			return fmt.Errorf("invalid file path %q", path)
		}
		if strings.HasSuffix(path, "/") || strings.HasSuffix(path, `\`) {
			return fmt.Errorf("file path %q ends with a separator", path)
		}
	}
	return nil
}

// FindExecutable locates a dependency binary on PATH or in explicit extra
// directories. It never executes the candidate. Extra directories are used for
// well-known Windows install locations that are often absent from a service
// account's PATH.
func FindExecutable(name string, extraDirs ...string) (string, error) {
	if strings.TrimSpace(name) == "" {
		return "", fmt.Errorf("executable name is empty")
	}
	if strings.ContainsAny(name, `/\`) {
		candidate := filepath.Clean(name)
		if err := checkExecutableCandidate(candidate); err == nil {
			return candidate, nil
		} else {
			return "", err
		}
	}
	if found, err := exec.LookPath(name); err == nil && found != "" {
		abs, absErr := filepath.Abs(found)
		if absErr == nil {
			found = abs
		}
		if err := checkExecutableCandidate(found); err == nil {
			return found, nil
		}
	}
	var firstErr error
	for _, dir := range extraDirs {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		for _, candidateName := range executableCandidateNames(name) {
			candidate := filepath.Join(dir, candidateName)
			if err := checkExecutableCandidate(candidate); err == nil {
				return candidate, nil
			} else if firstErr == nil {
				firstErr = err
			}
		}
	}
	if firstErr != nil {
		return "", firstErr
	}
	return "", fmt.Errorf("%s not found on PATH or in known install locations", name)
}

func checkExecutableCandidate(candidate string) error {
	info, err := os.Stat(candidate)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", candidate)
	}
	return checkExecutableMode(info.Mode())
}
