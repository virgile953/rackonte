//go:build windows

package main

import (
	"strings"
	"testing"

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
