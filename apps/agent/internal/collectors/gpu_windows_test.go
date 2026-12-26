//go:build windows

package collectors

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestGPUsWindowsMissingExecutableClassification(t *testing.T) {
	originalFind := nvidiaSMIFindExecutable
	originalRun := nvidiaSMIRun
	t.Cleanup(func() {
		nvidiaSMIFindExecutable = originalFind
		nvidiaSMIRun = originalRun
	})
	nvidiaSMIFindExecutable = func() (string, error) { return "", errors.New("not found") }
	set := &Set{}
	_, err := set.GPUs(context.Background())
	if err == nil {
		t.Fatal("expected error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrNvidiaSMIUnavailable) {
		t.Fatalf("sentinel missing: %v", err)
	}
}

func TestGPUsWindowsRunsFixtureAndParsesCSV(t *testing.T) {
	originalFind := nvidiaSMIFindExecutable
	originalRun := nvidiaSMIRun
	t.Cleanup(func() {
		nvidiaSMIFindExecutable = originalFind
		nvidiaSMIRun = originalRun
	})
	nvidiaSMIFindExecutable = func() (string, error) { return `C:\Windows\System32\nvidia-smi.exe`, nil }
	calls := 0
	nvidiaSMIRun = func(_ context.Context, binary string) ([]byte, error) {
		calls++
		if binary != `C:\Windows\System32\nvidia-smi.exe` {
			t.Fatalf("binary = %q", binary)
		}
		return []byte("0, Test GPU, 42, 1024, 4096, 55, 100.5\n1, Other GPU, [N/A], [N/A], [N/A], 40, [N/A]\n"), nil
	}
	set := &Set{}
	samples, err := set.GPUs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if calls != 1 || len(samples) != 2 {
		t.Fatalf("calls=%d samples=%+v", calls, samples)
	}
	if samples[0].UtilizationPct == nil || *samples[0].UtilizationPct != 42 {
		t.Fatalf("first = %+v", samples[0])
	}
	if samples[1].UtilizationPct != nil || samples[1].MemoryUsedBytes != nil {
		t.Fatalf("N/A should stay null: %+v", samples[1])
	}

	nvidiaSMIRun = func(context.Context, string) ([]byte, error) { return nil, errors.New("exit status 9") }
	if _, err := set.GPUs(context.Background()); err == nil {
		t.Fatal("expected run failure")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("failed nvidia-smi should be missing-dependency: %q %v", reason, err)
	} else if !errors.Is(err, ErrNvidiaSMIUnavailable) {
		t.Fatalf("sentinel missing: %v", err)
	}
}

func TestNvidiaSMIDefaultDiscoveryWindows(t *testing.T) {
	originalStat := nvidiaSMIStatFile
	originalLook := nvidiaSMILookPath
	originalVerify := verifyDiscoveredExecutable
	t.Cleanup(func() {
		nvidiaSMIStatFile = originalStat
		nvidiaSMILookPath = originalLook
		verifyDiscoveredExecutable = originalVerify
	})
	verifyDiscoveredExecutable = func(string) error { return nil }
	dir := t.TempDir()
	binary := filepath.Join(dir, "nvidia-smi.exe")
	if err := os.WriteFile(binary, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ProgramW6432", "")
	t.Setenv("ProgramFiles", "")
	t.Setenv("PROGRAMFILES", "")
	t.Setenv("ProgramFiles(x86)", "")
	t.Setenv("PROGRAMFILES(X86)", "")
	t.Setenv("SystemRoot", "")
	t.Setenv("SYSTEMROOT", "")
	t.Setenv("windir", "")
	nvidiaSMILookPath = func(string) (string, error) { return binary, nil }
	realStat := os.Stat
	nvidiaSMIStatFile = func(path string) (os.FileInfo, error) {
		if filepath.Clean(path) == filepath.Clean(binary) {
			return realStat(binary)
		}
		return nil, os.ErrNotExist
	}
	found, err := defaultFindNvidiaSMIExecutable()
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(found) != filepath.Clean(binary) {
		t.Fatalf("found = %q, want %q", found, binary)
	}
	nvidiaSMIStatFile = func(string) (os.FileInfo, error) { return nil, os.ErrNotExist }
	nvidiaSMILookPath = func(string) (string, error) { return "", os.ErrNotExist }
	if _, err := defaultFindNvidiaSMIExecutable(); err == nil {
		t.Fatal("expected not found error")
	}
}
