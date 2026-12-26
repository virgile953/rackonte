//go:build windows

package latency

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestWindowsTailscaleTrustedDirectoryDiscovery(t *testing.T) {
	previousVerify := verifyDiscoveredExecutable
	t.Cleanup(func() { verifyDiscoveredExecutable = previousVerify })
	verifyDiscoveredExecutable = func(string) error { return nil }

	base := t.TempDir()
	programFiles := filepath.Join(base, "Program Files")
	tailscaleDir := filepath.Join(programFiles, "Tailscale")
	if err := os.MkdirAll(tailscaleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	executablePath := filepath.Join(tailscaleDir, "tailscale.exe")
	if err := os.WriteFile(executablePath, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	previous := tailscaleTrustedDirectories
	tailscaleTrustedDirectories = func() []string { return []string{tailscaleDir} }
	defer func() { tailscaleTrustedDirectories = previous }()

	prober := &Prober{
		Now: time.Now,
		LookPath: func(string) (string, error) {
			return "", exec.ErrNotFound
		},
	}
	found, err := prober.discoverTailscale()
	if err != nil {
		t.Fatalf("discoverTailscale: %v", err)
	}
	if found != executablePath {
		t.Fatalf("found = %q, want %q", found, executablePath)
	}

	tailscaleTrustedDirectories = func() []string { return []string{filepath.Join(base, "empty")} }
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "tailscale", Method: "tailscale",
		Address: "100.64.0.2", IntervalSeconds: 60,
	})
	if measurement.Error == nil {
		t.Fatalf("expected missing tailscale error: %+v", measurement)
	}
	if !strings.Contains(*measurement.Error, "tailscale.exe") || !strings.Contains(*measurement.Error, "Tailscale") {
		t.Fatalf("error is not actionable: %q", *measurement.Error)
	}
	if len(*measurement.Error) > maxProbeErrorBytes {
		t.Fatalf("error not truncated: %d", len(*measurement.Error))
	}
}

func TestWindowsPathDiscoveryIgnoresCurrentDirectory(t *testing.T) {
	previousVerify := verifyDiscoveredExecutable
	t.Cleanup(func() { verifyDiscoveredExecutable = previousVerify })
	verifyDiscoveredExecutable = func(string) error { return nil }

	currentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(currentDir, "tailscale.exe"), []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(currentDir)
	t.Setenv("PATH", "")
	if found, err := findWindowsExecutable("tailscale"); err == nil {
		t.Fatalf("current directory executable resolved: %q", found)
	}
	trustedDir := filepath.Join(t.TempDir(), "bin with space")
	if err := os.MkdirAll(trustedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	trustedExe := filepath.Join(trustedDir, "tailscale.exe")
	if err := os.WriteFile(trustedExe, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", `".\relative";relative;"`+trustedDir+`"`)
	found, err := findWindowsExecutable("tailscale")
	if err != nil {
		t.Fatalf("findWindowsExecutable: %v", err)
	}
	if !strings.EqualFold(found, trustedExe) {
		t.Fatalf("found = %q, want %q", found, trustedExe)
	}
}

func TestWindowsConsoleCommandFlags(t *testing.T) {
	command := exec.Command("tailscale.exe")
	prepareWindowsConsoleCommand(command)
	if command.SysProcAttr == nil {
		t.Fatal("missing SysProcAttr")
	}
	if !command.SysProcAttr.HideWindow {
		t.Fatal("HideWindow not set")
	}
	if command.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("CREATE_NO_WINDOW missing: %#x", command.SysProcAttr.CreationFlags)
	}
}

func windowsComspec() string {
	if value := os.Getenv("COMSPEC"); value != "" {
		return value
	}
	return `C:\Windows\System32\cmd.exe`
}

func TestWindowsRunCommandCapturesOutputHidden(t *testing.T) {
	prober := &Prober{Now: time.Now}
	output, err := prober.runCommand(context.Background(), windowsComspec(), "/d", "/c", "echo", "latency-ok")
	if err != nil {
		t.Fatalf("runCommand: %v", err)
	}
	if !strings.Contains(string(output), "latency-ok") {
		t.Fatalf("output = %q", output)
	}
}

func TestWindowsRunCommandTimeoutKillsTree(t *testing.T) {
	prober := &Prober{Now: time.Now}
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	started := time.Now()
	_, err := prober.runCommand(ctx, windowsComspec(), "/d", "/c", "ping", "-n", "20", "127.0.0.1", ">", "nul")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want deadline exceeded", err)
	}
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
}
