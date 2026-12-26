//go:build windows

package collectors

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

type dockerCollector struct {
	mu       sync.Mutex
	previous map[string]dockerCPUPair
}

// dockerSocketFromEnv resolves the Docker named pipe endpoint on Windows.
// Supported sources, in order:
//   - DOCKER_HOST=npipe://... (Docker CLI format, normalized to \\.\pipe\...)
//   - DOCKER_SOCKET=npipe://... or a raw/forward-slash named pipe path
//   - default \\.\pipe\docker_engine (Docker Desktop / Docker Engine on Windows)
//
// Non-npipe DOCKER_HOST values are ignored just as Linux ignores non-unix
// DOCKER_HOST values. No TCP endpoint is ever used.
func dockerSocketFromEnv() string {
	if host := strings.TrimSpace(os.Getenv("DOCKER_HOST")); host != "" {
		if endpoint, ok := normalizeDockerPipeEndpoint(host); ok {
			return endpoint
		}
	}
	if socket := strings.TrimSpace(os.Getenv("DOCKER_SOCKET")); socket != "" {
		if endpoint, ok := normalizeDockerPipeEndpoint(socket); ok {
			return endpoint
		}
	}
	return defaultWindowsDockerPipe
}

// DockerSocketStatus probes the configured Windows named pipe with a short
// dial so stopped Docker, a missing pipe and access denied produce distinct,
// actionable errors. Any successful probe connection is closed immediately.
func (set *Set) DockerSocketStatus() error {
	endpoint, ok := normalizeDockerPipeEndpoint(set.DockerSocket)
	if !ok {
		if strings.TrimSpace(set.DockerSocket) == "" {
			return DependencyMissing("Docker named pipe is not configured", ErrDockerUnavailable)
		}
		return DependencyMissing(
			fmt.Sprintf("Docker endpoint %q is not a Windows named pipe (expected %s or npipe://...)", set.DockerSocket, defaultWindowsDockerPipe),
			ErrDockerUnavailable,
		)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 750*time.Millisecond)
	defer cancel()
	connection, err := winio.DialPipeContext(ctx, endpoint)
	if err != nil {
		return classifyDockerPipeError(endpoint, err)
	}
	_ = connection.Close()
	return nil
}

// DockerAvailable reports whether the configured named pipe accepts a probe
// connection.
func (set *Set) DockerAvailable() bool {
	return set.DockerSocketStatus() == nil
}

func dockerDial(ctx context.Context, endpoint string) (net.Conn, error) {
	normalized, ok := normalizeDockerPipeEndpoint(endpoint)
	if !ok {
		return nil, DependencyMissing(
			fmt.Sprintf("Docker endpoint %q is not a Windows named pipe", endpoint),
			ErrDockerUnavailable,
		)
	}
	connection, err := winio.DialPipeContext(ctx, normalized)
	if err != nil {
		return nil, classifyDockerPipeError(normalized, err)
	}
	return connection, nil
}

func classifyDockerPipeError(endpoint string, err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, windows.ERROR_ACCESS_DENIED):
		return PermissionDenied(
			fmt.Sprintf("Docker named pipe %s access denied", endpoint),
			errors.Join(ErrDockerAccessDenied, err),
		)
	case errors.Is(err, windows.ERROR_FILE_NOT_FOUND),
		errors.Is(err, windows.ERROR_PATH_NOT_FOUND),
		errors.Is(err, windows.ERROR_INVALID_NAME),
		errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED),
		errors.Is(err, windows.ERROR_BROKEN_PIPE):
		return DependencyMissing(
			fmt.Sprintf("Docker named pipe %s is not available (is Docker running?)", endpoint),
			errors.Join(ErrDockerUnavailable, err),
		)
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, winio.ErrTimeout):
		return TemporarilyUnavailable(
			fmt.Sprintf("Docker named pipe %s timed out", endpoint),
			errors.Join(ErrDockerUnavailable, err),
		)
	default:
		return TemporarilyUnavailable(
			fmt.Sprintf("Docker named pipe %s is not available: %v", endpoint, err),
			errors.Join(ErrDockerUnavailable, err),
		)
	}
}
