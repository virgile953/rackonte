//go:build windows

package collectors

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var (
	nvidiaSMIStatFile       = os.Stat
	nvidiaSMILookPath       = exec.LookPath
	nvidiaSMIFindExecutable = defaultFindNvidiaSMIExecutable
	nvidiaSMIRun            = runNvidiaSMICommand
)

// defaultFindNvidiaSMIExecutable searches standard NVIDIA/Windows locations
// first, then PATH. It never downloads or installs driver components.
func defaultFindNvidiaSMIExecutable() (string, error) {
	for _, directory := range nvidiaSMIWindowsLocations(os.Getenv) {
		candidate := strings.TrimRight(directory, `\/`) + `\nvidia-smi.exe`
		if info, err := nvidiaSMIStatFile(candidate); err == nil && info.Mode().IsRegular() &&
			verifyDiscoveredExecutable(candidate) == nil {
			return candidate, nil
		}
	}
	found, err := nvidiaSMILookPath("nvidia-smi.exe")
	if err == nil && found != "" {
		if info, statErr := nvidiaSMIStatFile(found); statErr == nil && info.Mode().IsRegular() &&
			verifyDiscoveredExecutable(found) == nil {
			if abs, absErr := filepath.Abs(found); absErr == nil {
				return abs, nil
			}
			return found, nil
		}
	}
	return "", fmt.Errorf("nvidia-smi.exe not found in PATH, System32 or NVIDIA NVSMI locations")
}

func runNvidiaSMICommand(ctx context.Context, binary string) ([]byte, error) {
	return runHiddenCommandContext(ctx, 5*time.Second, binary, nvidiaSMIQueryArgs...)
}

// nvidiaSMIOutput resolves nvidia-smi.exe and runs it hidden with a timeout.
// AMD/Intel live GPU utilization is intentionally not fabricated from
// unreliable generic counters; hardware inventory is still reported by the
// hardware collector. Missing nvidia-smi is a missing-dependency, not a zero
// metric.
func (set *Set) nvidiaSMIOutput(ctx context.Context) ([]byte, error) {
	binary, err := nvidiaSMIFindExecutable()
	if err != nil {
		return nil, DependencyMissing(
			"NVIDIA GPU metrics require nvidia-smi.exe (searched PATH, System32 and NVIDIA NVSMI locations); install or update NVIDIA graphics drivers",
			errors.Join(ErrNvidiaSMIUnavailable, err),
		)
	}
	output, err := nvidiaSMIRun(ctx, binary)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return nil, err
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, TemporarilyUnavailable(
				"nvidia-smi timed out",
				errors.Join(ErrNvidiaSMIUnavailable, err),
			)
		}
		return nil, DependencyMissing(
			"NVIDIA GPU metrics unavailable: nvidia-smi failed (no supported NVIDIA GPU or driver unavailable)",
			errors.Join(ErrNvidiaSMIUnavailable, err),
		)
	}
	return output, nil
}
