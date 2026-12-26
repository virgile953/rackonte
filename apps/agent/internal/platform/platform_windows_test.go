//go:build windows

package platform

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

func TestWindowsDefaultsAreProtectedPaths(t *testing.T) {
	data := DefaultDataDir()
	if !strings.HasSuffix(strings.ToLower(data), `\rackonte\agent`) {
		t.Fatalf("DefaultDataDir = %q", data)
	}
	if DefaultConfigPath() != filepath.Join(data, "agent.json") {
		t.Fatalf("DefaultConfigPath = %q", DefaultConfigPath())
	}
	if LogDir() != filepath.Join(data, "logs") || StateDir() != filepath.Join(data, "state") ||
		UpdateDir() != filepath.Join(data, "updates") {
		t.Fatalf("unexpected data directories")
	}
	if UpdateRequestPath() != filepath.Join(data, "state", "update-request.json") ||
		UpdateStatePath() != filepath.Join(data, "state", "update-state.json") {
		t.Fatalf("unexpected update paths")
	}
	if UninstallRequestPath() != filepath.Join(data, "uninstall-request") {
		t.Fatalf("UninstallRequestPath = %q", UninstallRequestPath())
	}
	if !strings.HasSuffix(strings.ToLower(InstallDir()), `\rackonte\agent`) ||
		!strings.HasPrefix(strings.ToLower(InstallDir()), strings.ToLower(programFilesDir())) {
		t.Fatalf("InstallDir = %q", InstallDir())
	}
	if ExecutableName() != "monitoring-agent.exe" {
		t.Fatalf("ExecutableName = %q", ExecutableName())
	}
	if SupportedCollectors() == nil || len(SupportedCollectors()) != 12 {
		t.Fatalf("windows supported collectors = %v", SupportedCollectors())
	}
	for _, key := range SupportedCollectors() {
		if key == "updates" {
			t.Fatal("updates must not be supported on Windows")
		}
	}
}

func TestWindowsConfigureCommandHidesConsole(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "exit", "0")
	ConfigureCommand(cmd)
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
		t.Fatalf("HideWindow not set: %+v", cmd.SysProcAttr)
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("CREATE_NO_WINDOW not set: %+x", cmd.SysProcAttr.CreationFlags)
	}
}

func TestWindowsAgentHasReadOnlyInstallPermissions(t *testing.T) {
	installDir := InstallDir()
	installBinary := InstallBinaryPath()
	readOnly := windows.ACCESS_MASK(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE)
	if got := agentPermissionsForPath(installDir); got != readOnly {
		t.Fatalf("install dir permissions = %#x, want %#x", got, readOnly)
	}
	if got := agentPermissionsForPath(installBinary); got != readOnly {
		t.Fatalf("install binary permissions = %#x, want %#x", got, readOnly)
	}
	if got := agentPermissionsForPath(DefaultConfigPath()); got != fileAllAccess {
		t.Fatalf("config permissions = %#x, want full access", got)
	}
}

func TestWindowsSecureWriteAndVerifyDACL(t *testing.T) {
	root := filepath.Join(t.TempDir(), "protected dir 数据")
	path := filepath.Join(root, "config.json")
	if err := SecureWriteFileAtomic(path, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatalf("SecureWriteFileAtomic: %v", err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		t.Fatalf("VerifyProtectedFile: %v", err)
	}
	if err := VerifyProtectedDir(root); err != nil {
		t.Fatalf("VerifyProtectedDir: %v", err)
	}
	data, err := ReadProtectedFile(path, 1024)
	if err != nil || string(data) != `{"ok":true}` {
		t.Fatalf("ReadProtectedFile = %q, %v", data, err)
	}
	// Replace existing file and ensure ACL remains protected.
	if err := SecureWriteFileAtomic(path, []byte(`{"ok":false}`), 0o600); err != nil {
		t.Fatalf("replace: %v", err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		t.Fatalf("VerifyProtectedFile after replace: %v", err)
	}
}

func TestWindowsSecureWriteReprotectsPreexistingUnprotectedTarget(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "custom parent")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyProtectedFile(path); err == nil {
		t.Fatal("expected pre-existing unprotected file to fail verification")
	}
	if err := SecureWriteFileAtomic(path, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatalf("replace unprotected file: %v", err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		t.Fatalf("replaced file did not receive protected DACL: %v", err)
	}
	data, err := ReadProtectedFile(path, 1024)
	if err != nil || string(data) != `{"ok":true}` {
		t.Fatalf("ReadProtectedFile = %q, %v", data, err)
	}
}

func TestWindowsVerifyRejectsUnprotectedFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "insecure.json")
	if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A freshly created file outside our protected helpers inherits the parent
	// DACL and is not protected; verification must fail closed.
	if err := VerifyProtectedFile(path); err == nil {
		t.Fatal("expected unprotected file verification to fail")
	}
}

func TestWindowsRejectReparsePoints(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "target")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Skipf("symlink creation unavailable: %v", err)
	}
	if err := RejectReparsePoints(link); err == nil {
		t.Fatal("expected reparse point rejection")
	}
	if err := RejectReparsePoints(dir); err != nil {
		t.Fatalf("regular directory rejected: %v", err)
	}
}

func TestWindowsVirtualServiceSIDDerivation(t *testing.T) {
	sid, err := virtualServiceSID("TrustedInstaller")
	if err != nil {
		t.Fatal(err)
	}
	if got := sid.String(); got != "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" {
		t.Fatalf("TrustedInstaller SID = %q", got)
	}
	agentSID, err := virtualServiceSID(ServiceName)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(agentSID.String(), "S-1-5-80-") {
		t.Fatalf("unexpected agent service SID %q", agentSID.String())
	}
}

func TestWindowsServiceStateMapping(t *testing.T) {
	cases := map[svc.State]string{
		svc.Stopped:         "stopped",
		svc.StartPending:    "start-pending",
		svc.StopPending:     "stop-pending",
		svc.Running:         "running",
		svc.ContinuePending: "continue-pending",
		svc.PausePending:    "pause-pending",
		svc.Paused:          "paused",
	}
	for state, want := range cases {
		if got := ServiceStateName(state); got != want {
			t.Errorf("ServiceStateName(%d) = %q, want %q", state, got, want)
		}
	}
}
