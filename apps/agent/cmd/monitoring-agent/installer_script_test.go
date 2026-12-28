package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/updater"
)

func repoFile(t *testing.T, relative string) string {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", filepath.FromSlash(relative))
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", relative, err)
	}
	return string(data)
}

func TestWindowsInstallerScriptSecurityInvariants(t *testing.T) {
	script := repoFile(t, "deploy/scripts/install-rackonte.ps1")
	for _, required := range []string{
		"[switch]$AllowLocalSystemFallback",
		"if ($AllowLocalSystemFallback) { $serviceInstallArgs += '--allow-localsystem-fallback' }",
		"[string]$AgentUrl = ''",
		".PARAMETER AgentUrl",
		"[switch]$RecoverIdentity",
		".PARAMETER RecoverIdentity",
		"@('enroll', '--replace-identity', '--config', $ConfigPath)",
		"function Assert-AgentUrl",
		"'--server-url', $agentBaseUrl",
		"trusted-release-keys.pem",
		"Set-ProtectedBinaryAcl -Path $script:TrustedReleaseKeysPath -ServiceRights 'Read'",
		"Assert-TrustedOwner",
		"Get-CustomReleasePublicKeyBlocks",
		"Get-PersistedCustomReleaseKeyBlocks",
		"Test-SharedSystemDirectory",
		"Test-DedicatedRackontePath",
		"Assert-ExistingProtectedDirectoryAclAndOwner",
		"$forbiddenAgentMask",
		"Assert-NoReparsePoint",
		"ReparsePoint",
		"AreAccessRulesProtected",
		"Set-ProtectedBinaryAcl",
		"New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')",
		"New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')",
		"Get-AgentServiceVirtualSidString",
		"$Acl.GetOwner([System.Security.Principal.SecurityIdentifier])",
		"Using dedicated installer temp root $workDirBase",
		"Initialize-InstallerLog",
		"[System.IO.FileMode]::CreateNew",
		"Wait-RackonteUninstallCompletion",
		"missing protocol compatibility metadata",
		"supported signed release catalog schema version",
		"X-Rackonte-Enrollment-Token",
		"Read-Host -AsSecureString",
	} {
		if !strings.Contains(script, required) {
			t.Errorf("installer script missing security invariant %q", required)
		}
	}
	for _, forbidden := range []string{
		"Set-ExecutionPolicy",
		"ServerCertificateValidationCallback",
		"Invoke-Expression",
		"-SkipCertificateCheck",
		"?token=",
		"New-Object System.Security.Principal.NTAccount('SYSTEM')",
		"New-Object System.Security.Principal.NTAccount('BUILTIN\\Administrators')",
		"New-Object System.Security.Principal.NTAccount('NT SERVICE\\RackonteAgent')",
		"BUILTIN\\Administrators'",
		"NT SERVICE\\RackonteAgent')",
	} {
		if strings.Contains(script, forbidden) {
			t.Errorf("installer script contains forbidden localized-account construction %q", forbidden)
		}
	}
	if regexp.MustCompile(`(?i)\biex\b`).MatchString(script) {
		t.Error("installer script contains iex")
	}
	if regexp.MustCompile(`(?i)\[System\.IO\.File\]::Replace\([^\r\n]*,\s*\$null\s*\)`).MatchString(script) {
		t.Error("installer script must not pass a null backup path to File.Replace (breaks PowerShell 5.1 and 7)")
	}
	if !strings.Contains(script, "[System.IO.File]::Replace($tempKeyPath, $script:TrustedReleaseKeysPath, $keyReplaceBackupPath)") {
		t.Error("installer custom release key replacement must use a concrete same-directory backup path")
	}
	if !strings.Contains(script, "if (Test-Path -LiteralPath $keyReplaceBackupPath)") {
		t.Error("installer must clean the custom release key replacement backup path")
	}
	rollbackIndex := strings.Index(script, "Write-InstallerLog 'Rolling back binary and service state.'")
	if rollbackIndex < 0 {
		t.Fatal("installer rollback block not found")
	}
	rollbackTail := script[rollbackIndex:]
	stopIndex := strings.Index(rollbackTail, "Stop-RackonteServiceIfRunning -Name $script:HelperServiceName")
	restoreIndex := strings.Index(rollbackTail, "Copy-Item -LiteralPath $rollback.BackupPath")
	if stopIndex < 0 || restoreIndex < 0 || stopIndex > restoreIndex {
		t.Fatal("installer must stop running services before restoring the previous binary during rollback")
	}
	replaceIndex := strings.Index(script, "[System.IO.File]::Move($tempKeyPath, $script:TrustedReleaseKeysPath)")
	if replaceIndex < 0 {
		t.Fatal("installer custom key atomic move step not found")
	}
	tail := script[replaceIndex:]
	flagIndex := strings.Index(tail, "$rollback.CustomKeyWritten = $true")
	aclIndex := strings.Index(tail, "Set-ProtectedBinaryAcl -Path $script:TrustedReleaseKeysPath -ServiceRights 'Read'")
	if flagIndex < 0 || aclIndex < 0 || flagIndex > aclIndex {
		t.Fatal("custom key rollback flag must be set immediately after replacement before post-replace ACL/assert steps")
	}
	if !strings.Contains(script, "$script:EmbeddedReleasePublicKeys") {
		t.Error("installer must embed trusted release public key(s)")
	}
	keysFile := repoFile(t, "config/official-release-keys.json")
	if !strings.Contains(keysFile, "MCowBQYDK2VwAyEAIDeHcvCXp/7k2Xa26VZUP7jbzCb8+92RtZO8/Iqm/hg=") {
		t.Fatal("official release key fixture changed unexpectedly")
	}
	if !strings.Contains(updater.OfficialReleasePublicKeyPEM, "MCowBQYDK2VwAyEAIDeHcvCXp/7k2Xa26VZUP7jbzCb8+92RtZO8/Iqm/hg=") ||
		!strings.Contains(script, "MCowBQYDK2VwAyEAIDeHcvCXp/7k2Xa26VZUP7jbzCb8+92RtZO8/Iqm/hg=") {
		t.Fatal("installer embedded public key does not match the Go official release key")
	}
}

func TestServerInstallScriptServesCanonicalInstaller(t *testing.T) {
	wrapper := repoFile(t, "apps/server/src/modules/enrollment/windows-install-script.ts")
	for _, required := range []string{
		"import installerScript from '../../../../../deploy/scripts/install-rackonte.ps1'",
		"return installerScript",
	} {
		if !strings.Contains(wrapper, required) {
			t.Errorf("server install script wrapper missing canonical import %q", required)
		}
	}
	if strings.Count(wrapper, "#Requires -Version") != 0 {
		t.Fatal("server wrapper must not maintain a second installer script copy")
	}
}
