//go:build linux

package collectors

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"time"
)

func (set *Set) tailscaleStatusOutput(ctx context.Context) ([]byte, error) {
	commandCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	command := exec.CommandContext(commandCtx, "tailscale", "status", "--json")
	output, err := command.Output()
	if err != nil && commandCtx.Err() != nil {
		err = commandCtx.Err()
	}
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return nil, DependencyMissing(
				"Tailscale CLI (tailscale) was not found on PATH; install Tailscale on this host",
				errors.Join(ErrTailscaleUnavailable, err),
			)
		}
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
