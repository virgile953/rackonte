//go:build linux

package collectors

import (
	"context"
	"errors"
	"os/exec"
	"time"
)

func (set *Set) nvidiaSMIOutput(ctx context.Context) ([]byte, error) {
	output, err := commandContext(ctx, 5*time.Second, "nvidia-smi", nvidiaSMIQueryArgs...)
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return nil, DependencyMissing(
				"nvidia-smi executable was not found on PATH; NVIDIA GPU metrics require NVIDIA driver tools",
				errors.Join(ErrNvidiaSMIUnavailable, err),
			)
		}
		return nil, err
	}
	return output, nil
}
