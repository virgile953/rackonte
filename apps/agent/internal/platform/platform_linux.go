//go:build linux

package platform

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

// Linux defaults are byte-compatible with the historical agent paths.
const (
	linuxConfigPath = "/etc/monitoring-agent/agent.json"
	linuxDataDir    = "/var/lib/monitoring-agent"
	linuxLogDir     = "/var/log/rackonte-agent"
	linuxStateDir   = "/var/lib/monitoring-agent/state"
	linuxUpdateDir  = "/var/lib/rackonte-agent/updates"
	linuxUpdateReq  = "/var/lib/rackonte-agent/update-request.json"
	linuxUpdateSt   = "/var/lib/rackonte-agent/update-state.json"
	linuxInstallDir = "/usr/local/bin"
	linuxBinaryName = "monitoring-agent"
)

func DefaultConfigPath() string    { return linuxConfigPath }
func DefaultDataDir() string       { return linuxDataDir }
func InstallDir() string           { return linuxInstallDir }
func ExecutableName() string       { return linuxBinaryName }
func LogDir() string               { return linuxLogDir }
func StateDir() string             { return linuxStateDir }
func UpdateDir() string            { return linuxUpdateDir }
func UpdateRequestPath() string    { return linuxUpdateReq }
func UpdateStatePath() string      { return linuxUpdateSt }
func UninstallRequestPath() string { return filepath.Join(linuxDataDir, UninstallRequestFileName) }
func CacheDir() string             { return linuxDataDir }
func TrustedReleaseKeysPath() string {
	// The admin-managed custom release key file is a Windows updater trust
	// feature; keep a deterministic cross-platform path for compilation/tests.
	return filepath.Join("/etc/rackonte", TrustedReleaseKeysFileName)
}
func RemoteConfigCachePath(dataDir, fileName string) string {
	if strings.TrimSpace(dataDir) == "" {
		dataDir = linuxDataDir
	}
	return filepath.Join(dataDir, fileName)
}

func executableCandidateNames(name string) []string {
	return []string{name}
}

func checkExecutableMode(mode os.FileMode) error {
	if mode.Perm()&0o111 == 0 {
		return fmt.Errorf("file is not executable")
	}
	return nil
}

// ConfigureCommand is a no-op on Linux; child processes inherit the terminal.
func ConfigureCommand(cmd *exec.Cmd) {}

// SecureMkdirAll creates path with mode perm if needed. Existing directories
// keep their permissions, matching the historical os.MkdirAll behavior.
func SecureMkdirAll(path string, perm os.FileMode) error {
	if err := validateProtectedTarget(path, false); err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			target, evalErr := filepath.EvalSymlinks(path)
			if evalErr != nil {
				return fmt.Errorf("resolve %s: %w", path, evalErr)
			}
			info, err = os.Stat(target)
			if err != nil {
				return err
			}
		}
		if !info.IsDir() {
			return fmt.Errorf("%s exists and is not a directory", path)
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(path, perm); err != nil {
		return err
	}
	// MkdirAll applies perm subject to umask; enforce the requested mode on the
	// directory we created.
	return os.Chmod(path, perm)
}

// SecureWriteFileAtomic writes data to a same-directory temporary file with
// mode perm (0600 for credentials), syncs it, then atomically renames it over
// path. The parent directory is created with 0700 when missing.
func SecureWriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	if err := validateProtectedTarget(path, true); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := SecureMkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create directory: %w", err)
	}
	// Refuse to write through a symlink target. Atomic rename would replace the
	// link itself, but rejecting it avoids surprising privilege-boundary abuse.
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to replace symlink %s", path)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	temporary, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	temporaryName := temporary.Name()
	cleanup := func() {
		_ = temporary.Close()
		_ = os.Remove(temporaryName)
	}
	if err := temporary.Chmod(perm); err != nil {
		cleanup()
		return err
	}
	if _, err := temporary.Write(data); err != nil {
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
	if err := os.Rename(temporaryName, path); err != nil {
		_ = os.Remove(temporaryName)
		return err
	}
	_ = os.Chmod(path, perm)
	if directory, dirErr := os.Open(dir); dirErr == nil {
		_ = directory.Sync()
		_ = directory.Close()
	}
	return nil
}

// ReadProtectedFile reads a bounded regular file without following symlinks.
func ReadProtectedFile(path string, maxBytes int64) ([]byte, error) {
	if err := validateProtectedTarget(path, true); err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	if maxBytes <= 0 {
		maxBytes = 1 << 20
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%s exceeds maximum size %d", path, maxBytes)
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%s exceeds maximum size %d", path, maxBytes)
	}
	return data, nil
}

// VerifyProtectedFile is a no-op on Linux to preserve historical permissions
// semantics (the agent still persists config files with mode 0600).
func VerifyProtectedFile(path string) error { return nil }

// VerifyProtectedDir checks that path is a directory. Linux does not require a
// Windows-style DACL.
func VerifyProtectedDir(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", path)
	}
	return nil
}

// RejectReparsePoints is a no-op on Linux; callers that need symlink rejection
// use SecureWriteFileAtomic/ReadProtectedFile which enforce O_NOFOLLOW checks.
func RejectReparsePoints(path string) error { return nil }

// OSInfo reads a non-sensitive summary of the Linux host.
func CurrentHostInfo() HostInfo {
	info := HostInfo{Platform: "linux", OS: "Linux", Arch: NormalizedArch()}
	if raw, err := os.ReadFile("/etc/os-release"); err == nil {
		values := map[string]string{}
		for _, line := range strings.Split(string(raw), "\n") {
			key, value, ok := strings.Cut(line, "=")
			if !ok {
				continue
			}
			values[strings.TrimSpace(key)] = strings.Trim(strings.TrimSpace(value), `"'`)
		}
		if name := values["PRETTY_NAME"]; name != "" {
			info.OS = name
		} else if name := values["NAME"]; name != "" {
			info.OS = name
		}
		if version := values["VERSION_ID"]; version != "" {
			info.Version = version
		}
	}
	if raw, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		info.Kernel = strings.TrimSpace(string(raw))
	}
	return info
}

// SupportedCollectors returns every protocol collector key on Linux.
func SupportedCollectors() []string {
	return append([]string{}, protocol.CollectorKeys...)
}

// QueryService reports the systemd unit state best-effort.
func QueryService(name string) (ServiceStatus, error) {
	status := ServiceStatus{Name: name, State: "not-installed"}
	unitNames := []string{name + ".service"}
	if name == ServiceName {
		unitNames = []string{"monitoring-agent.service", "rackonte-agent.service"}
	} else if name == HelperServiceName {
		unitNames = []string{"rackonte-agent-uninstall.path", "rackonte-agent-uninstall.service"}
	}
	var unitPath string
	var unitName string
	for _, candidateName := range unitNames {
		for _, base := range []string{"/etc/systemd/system", "/lib/systemd/system", "/usr/lib/systemd/system"} {
			candidate := filepath.Join(base, candidateName)
			if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
				unitPath = candidate
				unitName = candidateName
				break
			}
		}
		if unitPath != "" {
			break
		}
	}
	if unitPath == "" {
		status.Detail = "systemd unit not found"
		return status, nil
	}
	status.Installed = true
	status.Detail = "unit file " + unitPath
	if systemctl, err := exec.LookPath("systemctl"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, systemctl, "is-active", unitName).Output()
		if err == nil || len(output) > 0 {
			state := strings.TrimSpace(string(output))
			if state != "" {
				status.State = state
			}
		}
	}
	return status, nil
}
