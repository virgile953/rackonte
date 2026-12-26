//go:build windows

package main

import (
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

func TestBuildServiceCommandLineQuotesPathsWithSpaces(t *testing.T) {
	line := buildServiceCommandLine(`C:\Program Files\Rackonte\Agent\monitoring-agent.exe`, []string{"--config", `C:\ProgramData\Rackonte\Agent\agent.json`, "run"})
	if !strings.Contains(line, `"C:\Program Files\Rackonte\Agent\monitoring-agent.exe"`) {
		t.Fatalf("executable is not quoted: %s", line)
	}
	if !strings.Contains(line, `--config`) || !strings.HasSuffix(line, " run") {
		t.Fatalf("unexpected command line: %s", line)
	}
}

func TestPlatformServiceEntryRejectsMalformedInternalUninstallArguments(t *testing.T) {
	handled, code := platformServiceEntry([]string{updater.RemoteUninstallHelperFlag, "--purge"})
	if !handled || code != 2 {
		t.Fatalf("malformed internal helper request handled=%v code=%d, want true/2", handled, code)
	}
	handled, code = platformServiceEntry([]string{updater.RemoteUninstallHelperFlag})
	if !handled || code == 0 {
		t.Fatalf("untrusted test binary must be rejected by internal helper mode (handled=%v code=%d)", handled, code)
	}
}

func TestServiceSDDLParsesOnWindows(t *testing.T) {
	sid, err := platform.AgentServiceAccountSIDString()
	if err != nil {
		t.Fatal(err)
	}
	descriptor, err := windows.SecurityDescriptorFromString(buildServiceSDDL(sid))
	if err != nil || descriptor == nil {
		t.Fatalf("service SDDL failed to parse on Windows: %v", err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("service SDDL has no DACL: %v", err)
	}
}

func TestPlatformServiceStateNames(t *testing.T) {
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
		if got := platformServiceState(state); got != want {
			t.Errorf("platformServiceState(%d) = %q, want %q", state, got, want)
		}
	}
}
