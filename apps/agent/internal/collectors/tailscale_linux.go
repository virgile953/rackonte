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
	output, err := commandContext(ctx, 8*time.Second, "tailscale", "status", "--json")
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return nil, DependencyMissing(
				"Tailscale CLI (tailscale) was not found on PATH; install Tailscale on this host",
				errors.Join(ErrTailscaleUnavailable, err),
			)
		}
		return nil, fmt.Errorf("tailscale status failed: %w", err)
	}
	return output, nil
}
