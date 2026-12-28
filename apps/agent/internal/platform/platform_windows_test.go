//go:build windows

package platform

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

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
	if UninstallRequestPath() != filepath.Join(data, "state", "uninstall-request") {
		t.Fatalf("UninstallRequestPath = %q", UninstallRequestPath())
	}
	if CacheDir() != filepath.Join(data, "cache") {
		t.Fatalf("CacheDir = %q", CacheDir())
	}
	if TrustedReleaseKeysPath() != filepath.Join(InstallDir(), "trusted-release-keys.pem") {
		t.Fatalf("TrustedReleaseKeysPath = %q", TrustedReleaseKeysPath())
	}
	cachePath := RemoteConfigCachePath(`D:\CustomAgentData`, "monitoring-config-cache.json")
	if cachePath != filepath.Join(CacheDir(), "monitoring-config-cache.json") {
		t.Fatalf("RemoteConfigCachePath custom dataDir = %q, want fixed protected cache path", cachePath)
	}
	if !IsAgentWritablePath(cachePath) {
		t.Fatalf("fixed cache path %q must be agent-writable", cachePath)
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

func TestWindowsAgentHasLeastPrivilegePermissions(t *testing.T) {
	installDir := InstallDir()
	installBinary := InstallBinaryPath()
	readOnly := windows.ACCESS_MASK(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE)
	if got := agentPermissionsForPath(installDir, true); got != readOnly {
		t.Fatalf("install dir permissions = %#x, want %#x", got, readOnly)
	}
	if got := agentPermissionsForPath(installBinary, false); got != readOnly {
		t.Fatalf("install binary permissions = %#x, want %#x", got, readOnly)
	}
	configFileRead := windows.ACCESS_MASK(windows.FILE_GENERIC_READ)
	if got := agentPermissionsForPath(DefaultConfigPath(), false); got != configFileRead {
		t.Fatalf("config file permissions = %#x, want read-only %#x", got, configFileRead)
	}
	if got := agentPermissionsForPath(DefaultDataDir(), true); got != readOnly {
		t.Fatalf("data root (config parent) permissions = %#x, want read/execute only %#x", got, readOnly)
	}
	for _, writableDir := range []string{LogDir(), StateDir(), UpdateDir(), CacheDir()} {
		got := agentPermissionsForPath(writableDir, true)
		if got != agentWriteAccess {
			t.Fatalf("writable dir %s permissions = %#x, want %#x", writableDir, got, agentWriteAccess)
		}
		if got&windows.ACCESS_MASK(windows.WRITE_DAC|windows.WRITE_OWNER) != 0 {
			t.Fatalf("writable dir %s grants WRITE_DAC/WRITE_OWNER: %#x", writableDir, got)
		}
	}
	if got := agentPermissionsForPath(filepath.Join(StateDir(), "update-request.json"), false); got != agentWriteAccess {
		t.Fatalf("state file permissions = %#x, want write access without metadata rights", got)
	}
}

func setTestOwner(t *testing.T, path string) *windows.SID {
	t.Helper()
	tokenUser, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || tokenUser == nil || tokenUser.User.Sid == nil {
		t.Skipf("unable to read current token user: %v", err)
	}
	owner := tokenUser.User.Sid
	if isTrustedOwnerSID(owner) {
		owner, err = windows.CreateWellKnownSid(windows.WinBuiltinGuestsSid)
		if err != nil {
			t.Skipf("unable to choose untrusted owner SID: %v", err)
		}
	}
	if err := windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION,
		owner,
		nil,
		nil,
		nil,
	); err != nil {
		t.Skipf("process lacks privilege to set untrusted test owner on %s: %v", path, err)
	}
	return owner
}

func TestWindowsSharedSystemSubtreePolicy(t *testing.T) {
	systemRoot := strings.TrimSpace(os.Getenv("SystemRoot"))
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	privateDir := filepath.Join(t.TempDir(), "unprotected parent")
	rejected := []string{
		programDataDir(),
		filepath.Join(programDataDir(), "Microsoft"),
		filepath.Join(programDataDir(), "Packages"),
		programFilesDir(),
		filepath.Join(programFilesDir(), "Common Files"),
		systemRoot,
		filepath.Join(systemRoot, "System32"),
		filepath.Join(systemRoot, "SysWOW64"),
		filepath.Join(systemRoot, "System32", "drivers"),
	}
	for _, path := range rejected {
		if !isSharedSystemDirectory(path) {
			t.Errorf("shared/system subtree %q was accepted for ACL rewrite", path)
		}
	}
	allowed := []string{
		filepath.Join(programFilesDir(), "Rackonte", "Agent"),
		filepath.Join(programDataDir(), "Rackonte", "Agent"),
		filepath.Join(programDataDir(), "Rackonte", "CustomConfig"),
		privateDir,
	}
	for _, path := range allowed {
		if isSharedSystemDirectory(path) {
			t.Errorf("dedicated/private path %q was rejected as shared system directory", path)
		}
	}
}

func TestWindowsOwnerVerificationAndRepair(t *testing.T) {
	root := filepath.Join(t.TempDir(), "protected root")
	if err := SecureMkdirAll(root, 0o700); err != nil {
		t.Fatalf("SecureMkdirAll: %v", err)
	}
	filePath := filepath.Join(root, "config.json")
	if err := SecureWriteFileAtomic(filePath, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatalf("SecureWriteFileAtomic: %v", err)
	}
	if err := VerifyProtectedFile(filePath); err != nil {
		t.Fatalf("initial VerifyProtectedFile: %v", err)
	}
	setTestOwner(t, filePath)
	if err := VerifyProtectedFile(filePath); err == nil {
		t.Fatal("attacker-owned protected file was accepted")
	}
	if err := SecureWriteFileAtomic(filePath, []byte(`{"ok":false}`), 0o600); err != nil {
		t.Fatalf("SecureWriteFileAtomic did not repair attacker-owned file: %v", err)
	}
	if err := VerifyProtectedFile(filePath); err != nil {
		t.Fatalf("repaired file failed verification: %v", err)
	}

	dirPath := filepath.Join(t.TempDir(), "attacker dir")
	if err := SecureMkdirAll(dirPath, 0o700); err != nil {
		t.Fatalf("SecureMkdirAll dir: %v", err)
	}
	setTestOwner(t, dirPath)
	if err := VerifyProtectedDir(dirPath); err == nil {
		t.Fatal("attacker-owned protected directory was accepted")
	}
	if err := SecureMkdirAll(dirPath, 0o700); err != nil {
		t.Fatalf("SecureMkdirAll did not repair attacker-owned directory: %v", err)
	}
	if err := VerifyProtectedDir(dirPath); err != nil {
		t.Fatalf("repaired directory failed verification: %v", err)
	}
}

func setTestOwnerSID(t *testing.T, path string, owner *windows.SID) {
	t.Helper()
	if err := windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION,
		owner,
		nil,
		nil,
		nil,
	); err != nil {
		t.Skipf("process lacks privilege to set test owner %s on %s: %v", owner.String(), path, err)
	}
}

func TestWindowsAgentOwnedFilesAllowedOnlyInWritablePaths(t *testing.T) {
	previous := agentWritablePathCheck
	t.Cleanup(func() { agentWritablePathCheck = previous })
	root := filepath.Join(t.TempDir(), "agent writable root")
	agentWritablePathCheck = func(path string) bool {
		clean := filepath.Clean(path)
		return strings.EqualFold(clean, filepath.Clean(root)) || IsWithin(root, clean)
	}
	if err := SecureMkdirAll(root, 0o700); err != nil {
		t.Fatalf("SecureMkdirAll agent-writable root: %v", err)
	}
	agentSID, err := AgentServiceAccountSID()
	if err != nil {
		t.Fatal(err)
	}
	writablePath := filepath.Join(root, "update-request.json")
	if err := SecureWriteFileAtomic(writablePath, []byte(`{"initial":true}`), 0o600); err != nil {
		t.Fatalf("initial SecureWriteFileAtomic failed: %v", err)
	}
	setTestOwnerSID(t, writablePath, agentSID)
	if !ownerTrustedForPath(writablePath, agentSID) {
		t.Fatal("agent-owned file must be accepted in an agent-writable path")
	}
	// An agent-created/agent-owned writable file with the protected ACL remains
	// valid while the low-privilege agent service owns it.
	if err := VerifyProtectedFile(writablePath); err != nil {
		t.Fatalf("agent-owned writable file failed verification: %v", err)
	}
	// A privileged helper/admin rewrite over an agent-owned writable target
	// must succeed. Non-agent writers normalize ownership to a trusted
	// principal instead of trying to assign the agent virtual service SID
	// (which fails with ERROR_INVALID_OWNER under LocalSystem).
	if err := SecureWriteFileAtomic(writablePath, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatalf("privileged SecureWriteFileAtomic over agent-owned writable file failed: %v", err)
	}
	owner, err := currentOwner(writablePath)
	if err != nil {
		t.Fatal(err)
	}
	if currentProcessIsAgentServiceAccount() {
		if !owner.Equals(agentSID) && !ownerTrustedForPath(writablePath, owner) {
			t.Fatalf("agent-service writable file owner is not accepted: %s", owner.String())
		}
	} else if !isTrustedOwnerSID(owner) || isAgentServiceSID(owner) {
		t.Fatalf("privileged write over agent-owned writable file must normalize to a trusted owner, got %s", owner.String())
	}
	if err := VerifyProtectedFile(writablePath); err != nil {
		t.Fatalf("rewritten writable file failed verification: %v", err)
	}

	readOnlyRoot := filepath.Join(t.TempDir(), "read only root")
	if err := os.MkdirAll(readOnlyRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	readOnlyPath := filepath.Join(readOnlyRoot, "agent.json")
	if err := os.WriteFile(readOnlyPath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	setTestOwnerSID(t, readOnlyPath, agentSID)
	if ownerTrustedForPath(readOnlyPath, agentSID) {
		t.Fatal("agent ownership must be rejected on read-only protected paths")
	}
	if err := VerifyProtectedFile(readOnlyPath); err == nil {
		t.Fatal("agent-owned read-only file was accepted")
	}
	// Rewriting an agent-owned read-only path must repair the owner to a
	// trusted principal while keeping the protected read-only ACL.
	if err := SecureWriteFileAtomic(readOnlyPath, []byte(`{"repaired":true}`), 0o600); err != nil {
		t.Fatalf("SecureWriteFileAtomic repair read-only path: %v", err)
	}
	repairedOwner, err := currentOwner(readOnlyPath)
	if err != nil {
		t.Fatal(err)
	}
	if isAgentServiceSID(repairedOwner) || !ownerTrustedForPath(readOnlyPath, repairedOwner) {
		t.Fatalf("read-only path owner was not repaired to a trusted principal: %s", repairedOwner.String())
	}
	if err := VerifyProtectedFile(readOnlyPath); err != nil {
		t.Fatalf("repaired read-only file failed verification: %v", err)
	}
}

func TestWindowsPreferredOwnerOnlyPreservedForAgentServiceToken(t *testing.T) {
	previousWritable := agentWritablePathCheck
	previousToken := processTokenUserSID
	t.Cleanup(func() {
		agentWritablePathCheck = previousWritable
		processTokenUserSID = previousToken
	})
	root := filepath.Join(t.TempDir(), "agent writable root")
	agentWritablePathCheck = func(path string) bool {
		clean := filepath.Clean(path)
		return strings.EqualFold(clean, filepath.Clean(root)) || IsWithin(root, clean)
	}
	agentSID, err := AgentServiceAccountSID()
	if err != nil {
		t.Fatal(err)
	}
	writablePath := filepath.Join(root, "state", "update-state.json")
	readOnlyPath := filepath.Join(t.TempDir(), "config", "agent.json")
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		t.Fatal(err)
	}
	adminSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	setToken := func(sid *windows.SID) {
		t.Helper()
		processTokenUserSID = func() (*windows.SID, error) {
			return sid.Copy()
		}
	}
	setToken(systemSID)
	if got := preferredOwnerForAtomicReplace(writablePath, agentSID); got != nil {
		t.Fatalf("LocalSystem token must not preserve agent SID owner: %s", got.String())
	}
	setToken(adminSID)
	if got := preferredOwnerForAtomicReplace(writablePath, agentSID); got != nil {
		t.Fatalf("Administrators token must not preserve agent SID owner: %s", got.String())
	}
	setToken(agentSID)
	if got := preferredOwnerForAtomicReplace(writablePath, agentSID); got == nil || !got.Equals(agentSID) {
		t.Fatalf("actual agent service token should preserve its own accepted writable owner, got %v", got)
	}
	if got := preferredOwnerForAtomicReplace(readOnlyPath, agentSID); got != nil {
		t.Fatalf("agent SID owner must never be preserved on a read-only protected path: %s", got.String())
	}
	if got := preferredOwnerForAtomicReplace(writablePath, systemSID); got != nil {
		t.Fatalf("trusted SYSTEM owner does not need agent-owner restoration: %s", got.String())
	}
}

func TestWindowsVerifyRejectsAgentWriteOnReadOnlyPath(t *testing.T) {
	root := filepath.Join(t.TempDir(), "config parent")
	if err := SecureMkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "agent.json")
	if err := SecureWriteFileAtomic(path, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		t.Fatalf("baseline config verification: %v", err)
	}
	agentSID, err := AgentServiceAccountSID()
	if err != nil {
		t.Fatal(err)
	}
	systemSID, _ := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	adminSID, _ := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	entries := []windows.EXPLICIT_ACCESS{}
	for _, item := range []struct {
		sid  *windows.SID
		mask windows.ACCESS_MASK
	}{
		{systemSID, fileAllAccess},
		{adminSID, fileAllAccess},
		{agentSID, windows.ACCESS_MASK(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE)},
	} {
		entries = append(entries, windows.EXPLICIT_ACCESS{
			AccessPermissions: item.mask,
			AccessMode:        windows.SET_ACCESS,
			Inheritance:       windows.NO_INHERITANCE,
			Trustee: windows.TRUSTEE{
				TrusteeForm:  windows.TRUSTEE_IS_SID,
				TrusteeType:  windows.TRUSTEE_IS_UNKNOWN,
				TrusteeValue: windows.TrusteeValueFromSID(item.sid),
			},
		})
	}
	acl, err := windows.ACLFromEntries(entries, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION),
		nil,
		nil,
		acl,
		nil,
	); err != nil {
		t.Skipf("unable to apply test DACL: %v", err)
	}
	if err := VerifyProtectedFile(path); err == nil {
		t.Fatal("config path granting agent write was accepted")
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

func TestWindowsSecureWriteProtectsParentBeforeTempCreation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "unprotected parent")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := VerifyProtectedDir(dir); err == nil {
		t.Fatal("setup expected an unprotected parent directory")
	}
	path := filepath.Join(dir, "config.json")
	if err := SecureWriteFileAtomic(path, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatalf("SecureWriteFileAtomic: %v", err)
	}
	if err := VerifyProtectedDir(dir); err != nil {
		t.Fatalf("parent directory was not protected before/after write: %v", err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		t.Fatalf("written file not protected: %v", err)
	}
	if !isSharedSystemDirectory(programDataDir()) {
		t.Fatalf("ProgramData root %q should be treated as shared", programDataDir())
	}
	if isSharedSystemDirectory(dir) {
		t.Fatalf("private test directory %q misclassified as shared", dir)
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

func TestWindowsAgentServiceAccountSIDStringMatchesDerivation(t *testing.T) {
	sid, err := virtualServiceSID(ServiceName)
	if err != nil {
		t.Fatal(err)
	}
	exported, err := AgentServiceAccountSIDString()
	if err != nil {
		t.Fatal(err)
	}
	if exported != sid.String() {
		t.Fatalf("AgentServiceAccountSIDString = %q, want %q", exported, sid.String())
	}
}

func TestWindowsProtectPrivilegedFileAppliesProtectedDACL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "uninstall-helper.exe")
	if err := os.WriteFile(path, []byte("synthetic"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := ProtectPrivilegedFile(path); err != nil {
		t.Fatalf("ProtectPrivilegedFile: %v", err)
	}
	if err := VerifyProtectedFile(path); err != nil {
		t.Fatalf("VerifyProtectedFile after ProtectPrivilegedFile: %v", err)
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("read DACL after hardening: %v", err)
	}
	agentSID, err := AgentServiceAccountSID()
	if err != nil {
		t.Fatal(err)
	}
	// Privileged-only helper copies must not grant the unprivileged agent SID.
	base := unsafe.Pointer(dacl)
	acl := (*aclHeader)(base)
	offset := uintptr(unsafe.Sizeof(aclHeader{}))
	for index := 0; index < int(acl.AceCount); index++ {
		header := (*aceHeader)(unsafe.Add(base, offset))
		if header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE {
			headerSize := uintptr(unsafe.Sizeof(aceHeader{}))
			sid := (*windows.SID)(unsafe.Add(base, offset+headerSize+4))
			if sid.Equals(agentSID) {
				t.Fatalf("privileged file DACL grants access to agent service SID %s", agentSID.String())
			}
		}
		offset += uintptr(header.AceSize)
	}
	link := filepath.Join(t.TempDir(), "link.exe")
	if err := os.Symlink(path, link); err != nil {
		t.Skipf("symlink creation unavailable: %v", err)
	}
	if err := ProtectPrivilegedFile(link); err == nil {
		t.Fatal("expected reparse point rejection")
	}
}

func TestWindowsServiceAccountNameMatchingResolvesLocalizedNamesBySID(t *testing.T) {
	for _, account := range []string{ServiceAccountName, `NT SERVICE\RackonteAgent`} {
		if !IsAgentVirtualServiceAccountName(account) {
			t.Fatalf("agent virtual account %q was not recognized", account)
		}
		if IsLocalSystemServiceAccountName(account) {
			t.Fatalf("agent virtual account %q was misclassified as LocalSystem", account)
		}
	}
	for _, account := range []string{"LocalSystem", `NT AUTHORITY\SYSTEM`} {
		if !IsLocalSystemServiceAccountName(account) {
			t.Fatalf("LocalSystem account %q was not recognized", account)
		}
		if IsAgentVirtualServiceAccountName(account) {
			t.Fatalf("LocalSystem account %q was misclassified as the agent service account", account)
		}
	}
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		t.Fatal(err)
	}
	localizedName, domain, _, err := systemSID.LookupAccount("")
	if err != nil || strings.TrimSpace(localizedName) == "" {
		t.Fatalf("resolve localized LocalSystem account name: name=%q domain=%q err=%v", localizedName, domain, err)
	}
	qualified := localizedName
	if strings.TrimSpace(domain) != "" {
		qualified = domain + `\` + localizedName
	}
	for _, candidate := range []string{localizedName, qualified} {
		if !IsLocalSystemServiceAccountName(candidate) {
			t.Fatalf("localized LocalSystem account %q was not recognized by SID lookup", candidate)
		}
	}
	for _, account := range []string{"", `NT SERVICE\SomethingElse`, `NT AUTHORITY\SYSTEM`} {
		if account == `NT AUTHORITY\SYSTEM` {
			continue
		}
		if IsAgentVirtualServiceAccountName(account) || IsLocalSystemServiceAccountName(account) {
			t.Fatalf("unexpected account %q was recognized", account)
		}
	}
}

func TestWindowsTrustedAccountAndOwnerSIDChecksUseDerivedServiceSID(t *testing.T) {
	agentSID, err := AgentServiceAccountSID()
	if err != nil {
		t.Fatal(err)
	}
	if !isAgentServiceSID(agentSID) {
		t.Fatalf("derived agent SID %s was not recognized", agentSID.String())
	}
	found := false
	for _, sid := range trustedAccountSIDs() {
		if sid.Equals(agentSID) {
			found = true
		}
	}
	if !found {
		t.Fatalf("trustedAccountSIDs does not include derived agent SID %s", agentSID.String())
	}
}

func TestWindowsPerformanceMonitorUsersMembershipSeam(t *testing.T) {
	previous := localGroupAddMember
	t.Cleanup(func() { localGroupAddMember = previous })
	var seenGroup string
	var seenSID *windows.SID
	localGroupAddMember = func(groupName string, memberSID *windows.SID) error {
		seenGroup = groupName
		seenSID = memberSID
		return nil
	}
	added, err := EnsurePerformanceMonitorUsersMembership()
	if err != nil {
		t.Fatalf("EnsurePerformanceMonitorUsersMembership: %v", err)
	}
	if !added {
		t.Fatal("new membership should report added=true")
	}
	if seenGroup == "" {
		t.Fatal("localized Performance Monitor Users group name was not resolved")
	}
	expectedSID, err := AgentServiceAccountSID()
	if err != nil {
		t.Fatal(err)
	}
	if seenSID == nil || !seenSID.Equals(expectedSID) {
		t.Fatalf("added SID = %v, want agent virtual service SID", seenSID)
	}
	localGroupAddMember = func(string, *windows.SID) error {
		return windows.ERROR_MEMBER_IN_ALIAS
	}
	added, err = EnsurePerformanceMonitorUsersMembership()
	if err != nil || added {
		t.Fatalf("already-member result added=%v err=%v, want false/nil", added, err)
	}
	localGroupAddMember = func(string, *windows.SID) error {
		return windows.ERROR_ACCESS_DENIED
	}
	if _, err := EnsurePerformanceMonitorUsersMembership(); err == nil {
		t.Fatal("group membership failure was not surfaced")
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
