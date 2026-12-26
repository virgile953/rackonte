//go:build linux

package collectors

import (
	"context"
	"errors"
	"testing"
)

func TestGPUsMissingBinaryLinux(t *testing.T) {
	fakeCollectorBin(t, map[string]string{})
	set := &Set{}
	_, err := set.GPUs(context.Background())
	if err == nil {
		t.Fatal("expected missing nvidia-smi error")
	}
	if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	if !errors.Is(err, ErrNvidiaSMIUnavailable) {
		t.Fatalf("sentinel missing: %v", err)
	}
}

func TestGPUsFailedNvidiaSMILinuxIsDependencyMissing(t *testing.T) {
	fakeCollectorBin(t, map[string]string{
		"nvidia-smi": `#!/bin/sh
echo "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver." >&2
exit 9
`,
	})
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

func TestCollectGPUsWithFakeSMILinux(t *testing.T) {
	fakeCollectorBin(t, map[string]string{
		"nvidia-smi": `#!/bin/sh
echo "0, Test GPU, 42, 1024, 4096, 55, 100.5"
echo "1, Other GPU, [N/A], [N/A], [N/A], 40, [N/A]"
`,
	})
	set := &Set{}
	samples, err := set.GPUs(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 2 {
		t.Fatalf("samples = %+v", samples)
	}
	if samples[0].Name != "Test GPU" || samples[0].UtilizationPct == nil || *samples[0].UtilizationPct != 42 {
		t.Fatalf("first GPU = %+v", samples[0])
	}
	if samples[0].MemoryUsedBytes == nil || *samples[0].MemoryUsedBytes != 1024*1024*1024 {
		t.Fatalf("memory = %+v", samples[0].MemoryUsedBytes)
	}
	if samples[1].UtilizationPct != nil || samples[1].MemoryUsedBytes != nil || samples[1].PowerWatts != nil {
		t.Fatalf("N/A values should be null: %+v", samples[1])
	}
}
