//go:build windows

package updater

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"golang.org/x/sys/windows"
)

const remoteUninstallTempPattern = "rackonte-remote-uninstall-*.exe"

func scheduleRebootDelete(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return
	}
	_ = windows.MoveFileEx(ptr, nil, windows.MOVEFILE_DELAY_UNTIL_REBOOT)
}

func createProtectedTempSelfCopy(pattern string) (string, error) {
	executable, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("determine current executable: %w", err)
	}
	executable = filepath.Clean(executable)
	if err := platform.RejectReparsePoints(executable); err != nil {
		return "", err
	}
	source, err := os.Open(executable)
	if err != nil {
		return "", fmt.Errorf("open current executable: %w", err)
	}
	defer source.Close()
	temp, err := os.CreateTemp("", pattern)
	if err != nil {
		return "", fmt.Errorf("create temporary helper copy: %w", err)
	}
	tempPath := temp.Name()
	if _, err := io.Copy(temp, source); err != nil {
		_ = temp.Close()
		_ = os.Remove(tempPath)
		return "", fmt.Errorf("copy temporary helper: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		_ = os.Remove(tempPath)
		return "", fmt.Errorf("sync temporary helper: %w", err)
	}
	if err := temp.Close(); err != nil {
		_ = os.Remove(tempPath)
		return "", fmt.Errorf("close temporary helper: %w", err)
	}
	if err := platform.ProtectPrivilegedFile(tempPath); err != nil {
		_ = os.Remove(tempPath)
		return "", fmt.Errorf("protect temporary helper: %w", err)
	}
	return tempPath, nil
}

// LaunchRemoteUninstallHelper copies the installed helper executable to a
// protected temporary file and starts it detached in the fixed internal
// remote-uninstall mode. It accepts no paths or extra arguments; the temporary
// helper waits for this process to exit and then completes cleanup.
func LaunchRemoteUninstallHelper() error {
	executable, err := os.Executable()
	if err != nil {
		return fmt.Errorf("determine current executable: %w", err)
	}
	if !strings.EqualFold(filepath.Clean(executable), filepath.Clean(platform.InstallBinaryPath())) {
		return fmt.Errorf("remote uninstall helper must run from the installed agent binary")
	}
	tempPath, err := createProtectedTempSelfCopy(remoteUninstallTempPattern)
	if err != nil {
		return err
	}
	command := exec.Command(tempPath, RemoteUninstallHelperFlag)
	command.Stdin = nil
	command.Stdout = nil
	command.Stderr = nil
	command.Dir = os.TempDir()
	command.Env = SanitizedUninstallHelperEnv(os.Getpid())
	command.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.DETACHED_PROCESS,
	}
	if err := command.Start(); err != nil {
		_ = os.Remove(tempPath)
		return fmt.Errorf("start temporary remote uninstall helper: %w", err)
	}
	if command.Process != nil {
		_ = command.Process.Release()
	}
	return nil
}

func currentProcessIsPrivileged() bool {
	token := windows.GetCurrentProcessToken()
	if adminSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid); err == nil {
		if member, memberErr := token.IsMember(adminSID); memberErr == nil && member {
			return true
		}
	}
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return false
	}
	user, err := token.GetTokenUser()
	if err != nil || user == nil || user.User.Sid == nil {
		return false
	}
	return user.User.Sid.Equals(systemSID)
}

func remoteUninstallHelperPathValid(path string) error {
	clean := filepath.Clean(path)
	if strings.TrimSpace(clean) == "" || !filepath.IsAbs(clean) || strings.ContainsRune(clean, 0) {
		return fmt.Errorf("remote uninstall helper path is invalid")
	}
	base := strings.ToLower(filepath.Base(clean))
	if !strings.HasPrefix(base, "rackonte-remote-uninstall-") || filepath.Ext(base) != ".exe" {
		return fmt.Errorf("remote uninstall helper executable name is unexpected")
	}
	if !strings.EqualFold(filepath.Clean(filepath.Dir(clean)), filepath.Clean(os.TempDir())) {
		return fmt.Errorf("remote uninstall helper must run from the temporary directory")
	}
	if strings.EqualFold(clean, filepath.Clean(platform.InstallBinaryPath())) {
		return fmt.Errorf("remote uninstall helper must not run from the installed binary path")
	}
	return nil
}

func parentPIDFromEnv() (uint32, error) {
	raw := strings.TrimSpace(os.Getenv(UninstallWaitParentPIDEnv))
	if raw == "" {
		return 0, fmt.Errorf("remote uninstall helper requires a parent process id")
	}
	pid, err := strconv.ParseUint(raw, 10, 32)
	if err != nil || pid == 0 || uint32(pid) == windows.GetCurrentProcessId() {
		return 0, fmt.Errorf("remote uninstall helper parent process id is invalid")
	}
	return uint32(pid), nil
}

func waitForParentProcessExit(parentPID uint32) error {
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, parentPID)
	if err != nil {
		if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
			return nil // parent already exited
		}
		return fmt.Errorf("open parent process: %w", err)
	}
	defer windows.CloseHandle(handle)
	result, err := windows.WaitForSingleObject(handle, 30000)
	if err != nil {
		return fmt.Errorf("wait for parent process: %w", err)
	}
	if result == uint32(windows.WAIT_OBJECT_0) {
		return nil
	}
	if result == uint32(windows.WAIT_TIMEOUT) {
		return fmt.Errorf("timed out waiting for parent process to exit")
	}
	return fmt.Errorf("unexpected parent wait result %#x", result)
}

func resolveRemoteUninstallPaths() (Paths, error) {
	paths := DefaultPaths()
	status, err := platform.QueryService(platform.HelperServiceName)
	if err != nil {
		return paths, fmt.Errorf("query helper service: %w", err)
	}
	if status.Installed {
		configPath, commandErr := validateHelperServiceCommand(status.Binary, platform.InstallBinaryPath())
		if commandErr != nil {
			return paths, fmt.Errorf("validate installed helper service: %w", commandErr)
		}
		paths.ConfigPath = configPath
	}
	if err := ValidateProtectedHelperPaths(paths); err != nil {
		return paths, err
	}
	return paths, nil
}

func runRemoteUninstallHelper() error {
	executable, err := os.Executable()
	if err != nil {
		return fmt.Errorf("determine helper executable: %w", err)
	}
	executable = filepath.Clean(executable)
	if err := remoteUninstallHelperPathValid(executable); err != nil {
		return err
	}
	// Schedule only this temporary copy for reboot deletion even if a later
	// validation/cleanup step fails.
	defer scheduleRebootDelete(executable)
	if err := platform.RejectReparsePoints(executable); err != nil {
		return err
	}
	if err := platform.VerifyProtectedFile(executable); err != nil {
		return fmt.Errorf("temporary helper permissions are not secure: %w", err)
	}
	if !currentProcessIsPrivileged() {
		return fmt.Errorf("remote uninstall helper requires LocalSystem or elevated administrator privileges")
	}
	parentPID, err := parentPIDFromEnv()
	if err != nil {
		return err
	}
	if err := waitForParentProcessExit(parentPID); err != nil {
		return err
	}
	paths, err := resolveRemoteUninstallPaths()
	if err != nil {
		return err
	}
	if err := platform.VerifyProtectedDir(filepath.Dir(paths.UninstallMarker)); err != nil {
		return fmt.Errorf("uninstall marker directory is not protected: %w", err)
	}
	markerRaw, err := platform.ReadProtectedFile(paths.UninstallMarker, MaxMarkerBytes)
	if err != nil {
		return fmt.Errorf("read remote uninstall marker: %w", err)
	}
	marker, err := ParseUninstallMarker(markerRaw)
	if err != nil {
		return fmt.Errorf("invalid remote uninstall marker: %w", err)
	}
	ops := DefaultOperations()
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * time.Second)
		}
		if err := CheckUninstallPolicy(paths, ops); err != nil {
			return err
		}
		if err := cleanupRemoteUninstall(paths, marker, ops); err == nil {
			return nil
		} else {
			lastErr = err
		}
		// Retry transient failures while the durable marker still exists (the
		// policy/config and data are retained until after irreversible deletion).
		if _, statErr := os.Stat(paths.UninstallMarker); statErr != nil {
			break
		}
	}
	return lastErr
}

// RunRemoteUninstallHelperCLI is the entry point for the fixed internal
// remote-uninstall helper flag. It accepts no paths or arbitrary commands.
func RunRemoteUninstallHelperCLI() int {
	if err := runRemoteUninstallHelper(); err != nil {
		fmt.Fprintf(os.Stderr, "Rackonte Agent remote uninstall helper: %v\n", err)
		return 1
	}
	return 0
}
