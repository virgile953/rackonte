//go:build linux

package speedtest

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func linuxProcessGone(pid int) bool {
	deadline := time.Now().Add(2 * time.Second)
	for {
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil {
			return true
		}
		text := string(data)
		if index := strings.LastIndex(text, ")"); index >= 0 && index+2 < len(text) && text[index+2] == 'Z' {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestRunIperf3CancellationKillsChildProcessGroup(t *testing.T) {
	pidPath := filepath.Join(t.TempDir(), "child.pid")
	t.Setenv("FAKE_CHILD_PID", pidPath)
	fake := fakeIperf3(t, `sleep 30 &
echo $! > "$FAKE_CHILD_PID"
wait
`)
	port := tcpTestPort(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	go func() {
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			if data, err := os.ReadFile(pidPath); err == nil && strings.TrimSpace(string(data)) != "" {
				cancel(ErrCanceled)
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		cancel(ErrTimeout)
	}()
	result := RunIperf3(ctx, Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      5 * time.Second,
		LatencyProbes: 3,
		Binary:        fake,
	}, nil)
	if result.Status != StatusCanceled {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	data, err := os.ReadFile(pidPath)
	if err != nil {
		t.Fatalf("child pid was not recorded: %v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 1 {
		t.Fatalf("child pid = %q (%v)", data, err)
	}
	if !linuxProcessGone(pid) {
		t.Fatalf("child process %d survived cancellation", pid)
	}
}
