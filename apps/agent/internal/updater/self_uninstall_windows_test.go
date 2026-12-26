//go:build windows

package updater

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"golang.org/x/sys/windows"
)

func TestRemoteUninstallHelperPathValidation(t *testing.T) {
	valid := filepath.Join(os.TempDir(), "rackonte-remote-uninstall-test.exe")
	if err := remoteUninstallHelperPathValid(valid); err != nil {
		t.Fatalf("valid temporary helper path rejected: %v", err)
	}
	for _, invalid := range []string{
		platform.InstallBinaryPath(),
		filepath.Join(t.TempDir(), "rackonte-remote-uninstall-test.exe"),
		filepath.Join(os.TempDir(), "rackonte-uninstall-test.exe"),
		filepath.Join(os.TempDir(), "rackonte-remote-uninstall-test.txt"),
		"rackonte-remote-uninstall-test.exe",
	} {
		if err := remoteUninstallHelperPathValid(invalid); err == nil {
			t.Errorf("invalid remote uninstall helper path accepted: %s", invalid)
		}
	}
}

func TestParentPIDFromEnvValidation(t *testing.T) {
	t.Setenv(UninstallWaitParentPIDEnv, "")
	if _, err := parentPIDFromEnv(); err == nil {
		t.Fatal("empty parent pid accepted")
	}
	for _, invalid := range []string{"not-a-pid", "0", "-1", strconv.Itoa(int(windows.GetCurrentProcessId()))} {
		t.Setenv(UninstallWaitParentPIDEnv, invalid)
		if _, err := parentPIDFromEnv(); err == nil {
			t.Errorf("invalid parent pid %q accepted", invalid)
		}
	}
	t.Setenv(UninstallWaitParentPIDEnv, "4242")
	pid, err := parentPIDFromEnv()
	if err != nil || pid != 4242 {
		t.Fatalf("parentPIDFromEnv = %d, %v", pid, err)
	}
}

func TestWindowsDefaultOperationsLaunchRemoteUninstallHelper(t *testing.T) {
	ops := defaultOperations()
	if ops.LaunchRemoteUninstallHelper == nil {
		t.Fatal("Windows default operations must delegate remote uninstall to the protected temporary helper")
	}
}
