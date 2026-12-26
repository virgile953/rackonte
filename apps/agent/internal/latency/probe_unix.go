//go:build !windows

package latency

import (
	"context"
	"errors"
	"os/exec"
	"syscall"
)

func defaultLookPath() func(string) (string, error) {
	return exec.LookPath
}

func runPlatformCommand(ctx context.Context, path string, args ...string) ([]byte, error) {
	command := exec.CommandContext(ctx, path, args...) // #nosec G204 -- fixed arguments, no shell.
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Cancel = func() error {
		if command.Process == nil {
			return nil
		}
		return syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
	}
	return command.CombinedOutput()
}

func (prober *Prober) platformICMPProbe(ctx context.Context, address string) ICMPOutcome {
	ping, err := prober.lookPath("ping")
	if err != nil {
		return ICMPOutcome{
			Unsupported: true,
			Error:       "unsupported: ping executable is unavailable",
		}
	}
	output, _ := prober.runCommand(ctx, ping, "-n", "-c", "3", "-W", "1", address)
	return icmpOutcomeFromPingOutput(string(output))
}

func (prober *Prober) discoverTailscale() (string, error) {
	tailscale, err := prober.lookPath("tailscale")
	if err != nil {
		return "", errors.New("unsupported: tailscale CLI is unavailable")
	}
	return tailscale, nil
}
