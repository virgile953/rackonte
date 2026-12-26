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
	"syscall"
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
		if errors.Is(err, os.ErrPermission) {
			return PermissionDenied(
				fmt.Sprintf("Docker socket is not accessible: %v", err),
				errors.Join(ErrDockerAccessDenied, err),
			)
		}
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
	connection, err := dialer.DialContext(ctx, "unix", endpoint)
	if err != nil {
		return nil, classifyDockerSocketDialError(endpoint, err)
	}
	return connection, nil
}

func classifyDockerSocketDialError(endpoint string, err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, context.Canceled):
		return err
	case errors.Is(err, os.ErrPermission):
		return PermissionDenied(
			fmt.Sprintf("Docker socket %s access denied: %v", endpoint, err),
			errors.Join(ErrDockerAccessDenied, err),
		)
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, syscall.ETIMEDOUT):
		return TemporarilyUnavailable(
			fmt.Sprintf("Docker socket %s timed out", endpoint),
			errors.Join(ErrDockerUnavailable, err),
		)
	case errors.Is(err, syscall.ENOENT), errors.Is(err, syscall.ECONNREFUSED):
		return DependencyMissing(
			fmt.Sprintf("Docker socket %s is not available (is Docker running?): %v", endpoint, err),
			errors.Join(ErrDockerUnavailable, err),
		)
	default:
		return err
	}
}
