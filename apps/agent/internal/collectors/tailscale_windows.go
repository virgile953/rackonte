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

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

var (
	tailscaleStatFile       = os.Stat
	tailscaleLookPath       = exec.LookPath
	tailscaleFindExecutable = defaultFindTailscaleExecutable
	tailscaleRunStatus      = runTailscaleStatusCommand
)

// runHiddenCommandContext runs a fixed read-only command without flashing a
// console window on Windows (including under the service account in session 0)
// and enforces the timeout.
func runHiddenCommandContext(ctx context.Context, timeout time.Duration, name string, args ...string) ([]byte, error) {
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	command := exec.CommandContext(commandCtx, name, args...)
	platform.ConfigureCommand(command)
	output, err := command.Output()
	if err != nil && commandCtx.Err() != nil {
		return nil, commandCtx.Err()
	}
	return output, err
}

// defaultFindTailscaleExecutable searches standard Program Files locations
// first (service accounts have no user profile or per-user PATH), then PATH.
// It never downloads or installs Tailscale.
func defaultFindTailscaleExecutable() (string, error) {
	for _, directory := range tailscaleWindowsProgramDirs(os.Getenv) {
		candidate := strings.TrimRight(directory, `\/`) + `\tailscale.exe`
		if info, err := tailscaleStatFile(candidate); err == nil && info.Mode().IsRegular() &&
			verifyDiscoveredExecutable(candidate) == nil {
			return candidate, nil
		}
	}
	found, err := tailscaleLookPath("tailscale.exe")
	if err == nil && found != "" {
		if info, statErr := tailscaleStatFile(found); statErr == nil && info.Mode().IsRegular() &&
			verifyDiscoveredExecutable(found) == nil {
			if abs, absErr := filepath.Abs(found); absErr == nil {
				return abs, nil
			}
			return found, nil
		}
	}
	return "", fmt.Errorf("tailscale.exe not found in PATH or standard Program Files locations")
}

func runTailscaleStatusCommand(ctx context.Context, binary string) ([]byte, error) {
	return runHiddenCommandContext(ctx, 8*time.Second, binary, "status", "--json")
}

func (set *Set) tailscaleStatusOutput(ctx context.Context) ([]byte, error) {
	binary, err := tailscaleFindExecutable()
	if err != nil {
		return nil, DependencyMissing(
			"Tailscale executable (tailscale.exe) was not found in PATH or standard Program Files locations; install Tailscale on this host",
			errors.Join(ErrTailscaleUnavailable, err),
		)
	}
	output, err := tailscaleRunStatus(ctx, binary)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return nil, err
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, TemporarilyUnavailable(
				"tailscale status timed out",
				errors.Join(ErrTailscaleUnavailable, err),
			)
		}
		return nil, DependencyMissing(
			fmt.Sprintf("Tailscale status failed (is the Tailscale service running?): %v", err),
			errors.Join(ErrTailscaleUnavailable, err),
		)
	}
	return output, nil
}
