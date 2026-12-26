//go:build windows

package collectors

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func TestDockerSocketFromEnvWindows(t *testing.T) {
	t.Setenv("DOCKER_HOST", "")
	t.Setenv("DOCKER_SOCKET", "")
	if got := dockerSocketFromEnv(); got != defaultWindowsDockerPipe {
		t.Fatalf("default endpoint = %q", got)
	}
	t.Setenv("DOCKER_HOST", "npipe:////./pipe/custom_docker")
	if got := dockerSocketFromEnv(); got != `\\.\pipe\custom_docker` {
		t.Fatalf("DOCKER_HOST endpoint = %q", got)
	}
	t.Setenv("DOCKER_HOST", "tcp://127.0.0.1:2375")
	t.Setenv("DOCKER_SOCKET", `\\.\pipe\socket_docker`)
	if got := dockerSocketFromEnv(); got != `\\.\pipe\socket_docker` {
		t.Fatalf("DOCKER_SOCKET endpoint = %q", got)
	}
	t.Setenv("DOCKER_HOST", "npipe://./pipe/host_wins")
	t.Setenv("DOCKER_SOCKET", `\\.\pipe\socket_docker`)
	if got := dockerSocketFromEnv(); got != `\\.\pipe\host_wins` {
		t.Fatalf("DOCKER_HOST over socket = %q", got)
	}
}

func TestDockerClassifyPipeErrors(t *testing.T) {
	access := classifyDockerPipeError(`\\.\pipe\x`, windows.ERROR_ACCESS_DENIED)
	if reason, ok := UnavailableReason(access); !ok || reason != "permission-denied" {
		t.Fatalf("access reason = %q ok=%v err=%v", reason, ok, access)
	}
	missing := classifyDockerPipeError(`\\.\pipe\x`, windows.ERROR_FILE_NOT_FOUND)
	if reason, ok := UnavailableReason(missing); !ok || reason != "missing-dependency" {
		t.Fatalf("missing reason = %q ok=%v err=%v", reason, ok, missing)
	}
	timeout := classifyDockerPipeError(`\\.\pipe\x`, context.DeadlineExceeded)
	if reason, ok := UnavailableReason(timeout); !ok || reason != "temporarily-unavailable" {
		t.Fatalf("timeout reason = %q ok=%v err=%v", reason, ok, timeout)
	}
}

func TestDockerNamedPipeMissingAndInvalidEndpoint(t *testing.T) {
	set := &Set{DockerSocket: fmt.Sprintf(`\\.\pipe\rackonte-missing-%d`, time.Now().UnixNano())}
	if set.DockerAvailable() {
		t.Fatal("missing named pipe reported available")
	}
	if _, err := set.Containers(context.Background()); err == nil {
		t.Fatal("expected missing pipe error")
	} else if reason, ok := UnavailableReason(err); !ok || reason != "missing-dependency" {
		t.Fatalf("reason = %q ok=%v err=%v", reason, ok, err)
	}
	invalid := &Set{DockerSocket: "/var/run/docker.sock"}
	if invalid.DockerAvailable() {
		t.Fatal("unix socket path reported available on Windows")
	}
	if reason, ok := UnavailableReason(invalid.DockerSocketStatus()); !ok || reason != "missing-dependency" {
		t.Fatalf("invalid endpoint reason = %q ok=%v", reason, ok)
	}
}

func TestCollectContainersOverNamedPipe(t *testing.T) {
	pipePath := fmt.Sprintf(`\\.\pipe\rackonte-docker-test-%d`, time.Now().UnixNano())
	listener, err := winio.ListenPipe(pipePath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var statsCalls atomic.Int64
	handler := http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("content-type", "application/json")
		switch {
		case strings.HasSuffix(request.URL.Path, "/containers/json"):
			_, _ = writer.Write([]byte(`[
				{"Id":"container1","Names":["/web"],"Image":"nginx:latest","State":"running","Status":"Up 1 minute (healthy)","Created":1700000000},
				{"Id":"container2","Names":["/idle"],"Image":"busybox:latest","State":"exited","Status":"Exited (0) 2 hours ago","Created":1700000001}
			]`))
		case strings.HasSuffix(request.URL.Path, "/stats"):
			statsCalls.Add(1)
			_, _ = writer.Write([]byte(`{
				"cpu_stats":{"cpu_usage":{"total_usage":200},"system_cpu_usage":2000,"online_cpus":2},
				"precpu_stats":{"cpu_usage":{"total_usage":100},"system_cpu_usage":1000},
				"memory_stats":{"usage":1000,"limit":4096,"stats":{"inactive_file":100}},
				"networks":{"eth0":{"rx_bytes":500,"tx_bytes":600}},
				"blkio_stats":{"io_service_bytes_recursive":[{"op":"Read","value":1000},{"op":"Write","value":2000}]}
			}`))
		default:
			http.NotFound(writer, request)
		}
	})
	server := &http.Server{Handler: handler}
	go func() { _ = server.Serve(listener) }()
	defer server.Close()

	set := &Set{
		DockerSocket: pipePath,
		Now:          func() time.Time { return time.UnixMilli(1_000_000) },
	}
	if !set.DockerAvailable() {
		t.Fatalf("fake Docker named pipe not detected: %v", set.DockerSocketStatus())
	}
	containers, err := set.Containers(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(containers) != 2 {
		t.Fatalf("containers = %+v", containers)
	}
	web := containers[0]
	if web.Name != "web" || web.Image != "nginx:latest" || web.CPUPct == nil || *web.CPUPct != 20 {
		t.Fatalf("web = %+v", web)
	}
	if web.MemoryBytes == nil || *web.MemoryBytes != 900 {
		t.Fatalf("memory = %+v", web.MemoryBytes)
	}
	if statsCalls.Load() != 1 {
		t.Fatalf("stats calls = %d", statsCalls.Load())
	}
}
