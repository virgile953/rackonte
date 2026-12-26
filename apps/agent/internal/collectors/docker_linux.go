//go:build linux

package collectors

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
)

type dockerCollector struct {
	mu       sync.Mutex
	previous map[string]dockerCPUPair
}

func dockerSocketFromEnv() string {
	if host := os.Getenv("DOCKER_HOST"); strings.HasPrefix(host, "unix://") {
		return strings.TrimPrefix(host, "unix://")
	}
	if socket := os.Getenv("DOCKER_SOCKET"); socket != "" {
		return socket
	}
	return "/var/run/docker.sock"
}

// DockerSocketStatus explains why Docker collection is unavailable.
func (set *Set) DockerSocketStatus() error {
	if set.DockerSocket == "" {
		return DependencyMissing("Docker socket is not configured", ErrDockerUnavailable)
	}
	info, err := os.Stat(set.DockerSocket)
	if err != nil {
		return DependencyMissing(
			fmt.Sprintf("Docker socket is not available: %v", err),
			errors.Join(ErrDockerUnavailable, err),
		)
	}
	if info.Mode()&os.ModeSocket == 0 {
		return DependencyMissing(
			"Docker socket path is not a Unix socket",
			errors.Join(ErrDockerUnavailable, errors.New("not a Unix socket")),
		)
	}
	return nil
}

// DockerAvailable reports whether the configured Unix socket exists.
func (set *Set) DockerAvailable() bool {
	return set.DockerSocketStatus() == nil
}

func dockerDial(ctx context.Context, endpoint string) (net.Conn, error) {
	dialer := &net.Dialer{}
	return dialer.DialContext(ctx, "unix", endpoint)
}
