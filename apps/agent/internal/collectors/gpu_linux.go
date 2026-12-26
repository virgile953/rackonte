//go:build linux

package collectors

import (
	"context"
	"errors"
	"os/exec"
	"time"
)

func (set *Set) nvidiaSMIOutput(ctx context.Context) ([]byte, error) {
	commandCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	command := exec.CommandContext(commandCtx, "nvidia-smi", nvidiaSMIQueryArgs...)
	output, err := command.Output()
	if err != nil && commandCtx.Err() != nil {
		err = commandCtx.Err()
	}
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return nil, DependencyMissing(
				"nvidia-smi executable was not found on PATH; NVIDIA GPU metrics require NVIDIA driver tools",
				errors.Join(ErrNvidiaSMIUnavailable, err),
			)
		}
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
