package updater

import (
	"strings"
	"testing"
)

func TestParseInternalRemoteUninstallRequest(t *testing.T) {
	present, valid := ParseInternalRemoteUninstallRequest([]string{RemoteUninstallHelperFlag})
	if !present || !valid {
		t.Fatalf("exact internal flag should be accepted: present=%v valid=%v", present, valid)
	}
	for _, args := range [][]string{
		{"service", RemoteUninstallHelperFlag},
		{RemoteUninstallHelperFlag, "--config", `C:\evil\agent.json`},
		{RemoteUninstallHelperFlag, RemoteUninstallHelperFlag},
	} {
		present, valid := ParseInternalRemoteUninstallRequest(args)
		if !present || valid {
			t.Fatalf("malformed internal helper args accepted: %v (present=%v valid=%v)", args, present, valid)
		}
	}
	if present, valid := ParseInternalRemoteUninstallRequest([]string{"service", "status"}); present || valid {
		t.Fatal("normal CLI args misclassified as internal helper")
	}
}

func TestSanitizedUninstallHelperEnvClearsUntrustedVariables(t *testing.T) {
	t.Setenv("ProgramData", `D:\ProgramData`)
	t.Setenv("SystemRoot", `C:\Windows`)
	t.Setenv("RACKONTE_SECRET_TOKEN", "must-not-inherit")
	t.Setenv(UninstallWaitParentPIDEnv, "999")
	env := SanitizedUninstallHelperEnv(4242)
	joined := strings.Join(env, "\n")
	if strings.Contains(joined, "RACKONTE_SECRET_TOKEN") || strings.Contains(joined, "must-not-inherit") {
		t.Fatalf("untrusted environment variable inherited: %v", env)
	}
	if strings.Contains(joined, "RACKONTE_UNINSTALL_WAIT_PARENT_PID=999") {
		t.Fatalf("stale parent pid inherited: %v", env)
	}
	if !strings.Contains(joined, UninstallWaitParentPIDEnv+"=4242") {
		t.Fatalf("parent pid missing: %v", env)
	}
	if !strings.Contains(joined, `ProgramData=D:\ProgramData`) || !strings.Contains(joined, `SystemRoot=C:\Windows`) {
		t.Fatalf("required Windows path variables missing: %v", env)
	}
	waitCount := 0
	for _, entry := range env {
		if strings.HasPrefix(entry, UninstallWaitParentPIDEnv+"=") {
			waitCount++
		}
	}
	if waitCount != 1 {
		t.Fatalf("wait parent pid entries = %d, want 1: %v", waitCount, env)
	}
}
