package updater

import (
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

var versionOutputPattern = regexp.MustCompile(`\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b`)

// defaultInstalledVersion runs the fixed installed binary with --version and
// extracts its semantic version. The process is hidden on Windows.
func defaultInstalledVersion(binaryPath string) (string, error) {
	if strings.TrimSpace(binaryPath) == "" {
		return "", fmt.Errorf("binary path is empty")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, binaryPath, "--version")
	platform.ConfigureCommand(command)
	output, err := command.CombinedOutput()
	if err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("agent version check timed out")
		}
		return "", fmt.Errorf("agent version check failed: %w", err)
	}
	match := versionOutputPattern.FindStringSubmatch(string(output))
	if len(match) < 2 {
		return "", fmt.Errorf("agent version output was not recognized")
	}
	return match[1], nil
}

// HostArch supports x86_64 normalization on amd64 hosts.
func HostArch() string { return runtime.GOARCH }
