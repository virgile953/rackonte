//go:build linux

package collectors

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestCollectContainersOverUnixSocket(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "docker.sock")
	listener, err := net.Listen("unix", socketPath)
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
				"read":"2024-01-01T00:00:00Z","preread":"2024-01-01T00:00:00Z",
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
		DockerSocket: socketPath,
		Now:          func() time.Time { return time.UnixMilli(1_000_000) },
	}
	if !set.DockerAvailable() {
		t.Fatal("fake Docker socket not detected")
	}
	containers, err := set.Containers(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(containers) != 2 {
		t.Fatalf("containers = %+v", containers)
	}
	web := containers[0]
	if web.Name != "web" || web.Image != "nginx:latest" || web.State != "running" {
		t.Fatalf("web container = %+v", web)
	}
	if web.Health == nil || *web.Health != "healthy" {
		t.Fatalf("health = %+v", web.Health)
	}
	if web.CPUPct == nil || *web.CPUPct != 20 {
		t.Fatalf("cpu = %+v", web.CPUPct)
	}
	if web.MemoryBytes == nil || *web.MemoryBytes != 900 || web.MemoryLimitBytes == nil || *web.MemoryLimitBytes != 4096 {
		t.Fatalf("memory = %+v / %+v", web.MemoryBytes, web.MemoryLimitBytes)
	}
	if web.NetworkRxBytes == nil || *web.NetworkRxBytes != 500 || web.NetworkTxBytes == nil || *web.NetworkTxBytes != 600 {
		t.Fatalf("network = %+v / %+v", web.NetworkRxBytes, web.NetworkTxBytes)
	}
	if web.BlockReadBytes == nil || *web.BlockReadBytes != 1000 || web.BlockWriteBytes == nil || *web.BlockWriteBytes != 2000 {
		t.Fatalf("block = %+v / %+v", web.BlockReadBytes, web.BlockWriteBytes)
	}
	if web.CreatedAt == nil || *web.CreatedAt != 1_700_000_000_000 {
		t.Fatalf("createdAt = %+v", web.CreatedAt)
	}
	if statsCalls.Load() != 1 {
		t.Fatalf("stats calls = %d, want 1", statsCalls.Load())
	}
	if containers[1].CPUPct != nil || containers[1].State != "exited" {
		t.Fatalf("stopped container = %+v", containers[1])
	}
	if _, err := os.Stat(socketPath); err != nil {
		t.Fatalf("socket disappeared: %v", err)
	}
}

func TestClassifyDockerSocketDialErrorLinux(t *testing.T) {
	cases := []struct {
		err    error
		reason string
	}{
		{syscall.EACCES, "permission-denied"},
		{syscall.ECONNREFUSED, "missing-dependency"},
		{syscall.ENOENT, "missing-dependency"},
		{context.DeadlineExceeded, "temporarily-unavailable"},
	}
	for _, testCase := range cases {
		classified := classifyDockerSocketDialError("/var/run/docker.sock", testCase.err)
		if reason, ok := UnavailableReason(classified); !ok || reason != testCase.reason {
			t.Fatalf("err=%v classified=%v reason=%q ok=%v, want %q", testCase.err, classified, reason, ok, testCase.reason)
		}
	}
	if classified := classifyDockerSocketDialError("/var/run/docker.sock", context.Canceled); !errors.Is(classified, context.Canceled) {
		t.Fatalf("canceled should propagate: %v", classified)
	} else if _, ok := UnavailableReason(classified); ok {
		t.Fatalf("canceled must not be classified unavailable: %v", classified)
	}
}
