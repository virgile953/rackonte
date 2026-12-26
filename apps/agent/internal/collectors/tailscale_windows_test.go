//go:build windows

package collectors

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestTailscaleWindowsDiscovery(t *testing.T) {
	originalStat := tailscaleStatFile
	originalLook := tailscaleLookPath
	originalVerify := verifyDiscoveredExecutable
	t.Cleanup(func() {
		tailscaleStatFile = originalStat
		tailscaleLookPath = originalLook
		verifyDiscoveredExecutable = originalVerify
	})
	verifyDiscoveredExecutable = func(string) error { return nil }
	dir := t.TempDir()
	binary := filepath.Join(dir, "tailscale.exe")
	if err := os.WriteFile(binary, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	tailscaleStatFile = func(path string) (os.FileInfo, error) {
		if filepath.Clean(path) == filepath.Clean(binary) || filepath.Clean(path) == filepath.Clean(`C:\Program Files\Tailscale\tailscale.exe`) {
			return os.Stat(binary)
		}
		return nil, os.ErrNotExist
	}
	tailscaleLookPath = func(string) (string, error) { return "", os.ErrNotExist }
	t.Setenv("ProgramW6432", "")
	t.Setenv("ProgramFiles", "")
	t.Setenv("PROGRAMFILES", "")
	t.Setenv("ProgramFiles(x86)", "")
	t.Setenv("PROGRAMFILES(X86)", "")
	// The hard-coded Program Files candidate matches our stat stub.
	found, err := defaultFindTailscaleExecutable()
	if err != nil {
		t.Fatal(err)
	}
	if found != `C:\Program Files\Tailscale\tailscale.exe` {
		t.Fatalf("found = %q", found)
	}

	tailscaleStatFile = func(string) (os.FileInfo, error) { return nil, os.ErrNotExist }
	tailscaleLookPath = func(string) (string, error) { return "", os.ErrNotExist }
	if _, err := defaultFindTailscaleExecutable(); err == nil {
		t.Fatal("expected discovery error")
	}
}

func TestTailscaleWindowsMissingAndStoppedAreDependencyMissing(t *testing.T) {
	originalFind := tailscaleFindExecutable
	originalRun := tailscaleRunStatus
	t.Cleanup(func() {
		tailscaleFindExecutable = originalFind
		tailscaleRunStatus = originalRun
	})
	tailscaleFindExecutable = func() (string, error) { return "", errors.New("not found") }
	set := &Set{}
	if _, err := set.Tailscale(context.Background()); err == nil {
		t.Fatal("expected missing executable error")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	} else if !errors.Is(err, ErrTailscaleUnavailable) {
		t.Fatalf("sentinel missing: %v", err)
	}
	tailscaleFindExecutable = func() (string, error) { return `C:\Program Files\Tailscale\tailscale.exe`, nil }
	tailscaleRunStatus = func(context.Context, string) ([]byte, error) {
		return nil, errors.New("failed to connect to local tailscaled")
	}
	if _, err := set.Tailscale(context.Background()); err == nil {
		t.Fatal("expected stopped Tailscale error")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("stopped reason = %q ok=%v err=%v", reason, ok, err)
	}
}

func TestTailscaleWindowsSuccessParsesFixture(t *testing.T) {
	originalFind := tailscaleFindExecutable
	originalRun := tailscaleRunStatus
	t.Cleanup(func() {
		tailscaleFindExecutable = originalFind
		tailscaleRunStatus = originalRun
	})
	tailscaleFindExecutable = func() (string, error) { return `C:\Program Files\Tailscale\tailscale.exe`, nil }
	runCalls := 0
	tailscaleRunStatus = func(_ context.Context, binary string) ([]byte, error) {
		runCalls++
		if binary != `C:\Program Files\Tailscale\tailscale.exe` {
			t.Fatalf("binary = %q", binary)
		}
		return []byte(`{"BackendState":"Running","Self":{"ID":"node-1","HostName":"host","DNSName":"host.example.ts.net.","TailscaleIPs":["100.64.0.1"],"Online":true,"CurAddr":"192.0.2.1:41641"},"Peer":{"a":{"Online":true},"b":{"Online":false}}}`), nil
	}
	set := &Set{}
	info, err := set.Tailscale(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if runCalls != 1 || !info.Installed || info.DNSName == nil || *info.DNSName != "host.example.ts.net" {
		t.Fatalf("calls=%d info=%+v", runCalls, info)
	}
}
