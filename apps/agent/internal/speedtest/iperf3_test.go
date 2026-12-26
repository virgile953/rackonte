//go:build !windows

package speedtest

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseIperf3Line(t *testing.T) {
	cases := []struct {
		name     string
		line     string
		duration float64
		ok       bool
		summary  bool
		mbps     float64
		bytes    int64
	}{
		{
			name:     "interval megabytes",
			line:     "[  5]   0.00-1.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes",
			duration: 2,
			ok:       true,
			mbps:     105,
			bytes:    13_107_200,
		},
		{
			name:     "summary gigabytes",
			line:     "[  5]   0.00-10.00  sec  1.10 GBytes  9.42 Gbits/sec    0   1.00 MBytes",
			duration: 10,
			ok:       true,
			summary:  true,
			mbps:     9420,
			bytes:    1_181_116_006,
		},
		{
			name:     "kilobits",
			line:     "[  5]   1.00-2.00   sec  500 KBytes  800 Kbits/sec    0   1.00 MBytes",
			duration: 2,
			ok:       true,
			mbps:     0.8,
			bytes:    512_000,
		},
		{
			name:     "unrelated line",
			line:     "Connecting to host ping.online.net, port 5200",
			duration: 2,
			ok:       false,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			report, ok := parseIperf3Line(testCase.line, testCase.duration)
			if ok != testCase.ok {
				t.Fatalf("parse ok = %v, want %v", ok, testCase.ok)
			}
			if !ok {
				return
			}
			if report.Summary != testCase.summary {
				t.Fatalf("summary = %v, want %v", report.Summary, testCase.summary)
			}
			if report.Mbps != testCase.mbps {
				t.Fatalf("mbps = %v, want %v", report.Mbps, testCase.mbps)
			}
			if report.Bytes != testCase.bytes {
				t.Fatalf("bytes = %v, want %v", report.Bytes, testCase.bytes)
			}
		})
	}
}

func TestRunIperf3StreamsProgressAndFinalMetrics(t *testing.T) {
	fake := fakeIperf3(t, fakeIperf3Output)
	port := tcpTestPort(t)
	var mutex sync.Mutex
	events := make([]Event, 0, 16)
	result := RunIperf3(context.Background(), Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      2 * time.Second,
		LatencyProbes: 3,
		Binary:        fake,
	}, func(event Event) {
		mutex.Lock()
		defer mutex.Unlock()
		events = append(events, event)
	})
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	if result.LatencyMs == nil || *result.LatencyMs <= 0 {
		t.Fatalf("latency = %v", result.LatencyMs)
	}
	if result.JitterMs == nil {
		t.Fatal("expected jitter")
	}
	if result.DownloadMbps == nil || *result.DownloadMbps != 105 {
		t.Fatalf("download = %v", result.DownloadMbps)
	}
	if result.UploadMbps == nil || *result.UploadMbps != 105 {
		t.Fatalf("upload = %v", result.UploadMbps)
	}
	wantBytes := int64(2 * 25 * 1024 * 1024)
	if result.Bytes != wantBytes {
		t.Fatalf("bytes = %d, want %d", result.Bytes, wantBytes)
	}
	mutex.Lock()
	defer mutex.Unlock()
	phases := map[string]int{}
	downloadProgress := 0
	uploadProgress := 0
	for _, event := range events {
		phases[event.Phase]++
		if event.Progress < 0 || event.Progress > 1 {
			t.Fatalf("progress out of range: %f", event.Progress)
		}
		if event.Phase == "download" && event.CurrentMbps != nil && *event.CurrentMbps == 105 {
			downloadProgress++
		}
		if event.Phase == "upload" && event.CurrentMbps != nil && *event.CurrentMbps == 105 {
			uploadProgress++
		}
	}
	if phases["latency"] < 3 {
		t.Fatalf("latency events = %d", phases["latency"])
	}
	if downloadProgress < 2 || uploadProgress < 2 {
		t.Fatalf("interval progress download=%d upload=%d events=%+v", downloadProgress, uploadProgress, events)
	}
}

func TestRunIperf3UsesReverseForDownloadOnly(t *testing.T) {
	argsPath := filepath.Join(t.TempDir(), "args.txt")
	t.Setenv("FAKE_IPERF3_ARGS", argsPath)
	fake := fakeIperf3(t, `printf '%s\n' "$*" >> "$FAKE_IPERF3_ARGS"
`+fakeIperf3Output)
	port := tcpTestPort(t)
	result := RunIperf3(context.Background(), Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      2 * time.Second,
		LatencyProbes: 3,
		Binary:        fake,
	}, nil)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	content, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(content)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 invocations, got %d: %v", len(lines), lines)
	}
	if !strings.Contains(lines[0], "-R") {
		t.Fatalf("download invocation must use -R: %q", lines[0])
	}
	if strings.Contains(lines[1], "-R") {
		t.Fatalf("upload invocation must not use -R: %q", lines[1])
	}
	for _, line := range lines {
		if !strings.Contains(line, "-t 2") || !strings.Contains(line, "-i 1") {
			t.Fatalf("duration/interval missing: %q", line)
		}
	}
}

func TestRunIperf3RetriesWithoutForceflushForOldBuilds(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "state")
	t.Setenv("FAKE_IPERF3_STATE", statePath)
	fake := fakeIperf3(t, `if [ ! -f "$FAKE_IPERF3_STATE" ]; then
  touch "$FAKE_IPERF3_STATE"
  echo "iperf3: unrecognized option '--forceflush'" >&2
  exit 1
fi
`+fakeIperf3Output)
	port := tcpTestPort(t)
	result := RunIperf3(context.Background(), Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      2 * time.Second,
		LatencyProbes: 3,
		Binary:        fake,
	}, nil)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	if result.DownloadMbps == nil || *result.DownloadMbps != 105 {
		t.Fatalf("download = %v", result.DownloadMbps)
	}
}

func TestRunIperf3ReportsCancellationAndKillsProcess(t *testing.T) {
	fake := fakeIperf3(t, "sleep 30\n")
	port := tcpTestPort(t)
	ctx, cancel := context.WithCancelCause(context.Background())
	go func() {
		time.Sleep(150 * time.Millisecond)
		cancel(ErrCanceled)
	}()
	started := time.Now()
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
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Fatalf("cancellation took too long: %s", elapsed)
	}
}

func TestRunIperf3ReportsTimeout(t *testing.T) {
	fake := fakeIperf3(t, "sleep 30\n")
	port := tcpTestPort(t)
	ctx, cancel := context.WithTimeoutCause(context.Background(), 200*time.Millisecond, ErrTimeout)
	defer cancel()
	started := time.Now()
	result := RunIperf3(ctx, Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      5 * time.Second,
		LatencyProbes: 3,
		Binary:        fake,
	}, nil)
	if result.Status != StatusTimedOut {
		t.Fatalf("status = %s (%s)", result.Status, result.Error)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Fatalf("timeout took too long: %s", elapsed)
	}
}

func TestRunIperf3ReportsMissingBinary(t *testing.T) {
	result := RunIperf3(context.Background(), Iperf3Options{
		Host:          "127.0.0.1",
		Port:          5200,
		Duration:      time.Second,
		LatencyProbes: 3,
		Binary:        filepath.Join(t.TempDir(), "missing-iperf3"),
	}, nil)
	if result.Status != StatusFailed {
		t.Fatalf("status = %s", result.Status)
	}
	if !strings.Contains(result.Error, "iperf3") || !strings.Contains(result.Error, "install") {
		t.Fatalf("missing binary error is unclear: %q", result.Error)
	}
}

func TestRunIperf3ReportsTargetErrors(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	result := RunIperf3(context.Background(), Iperf3Options{
		Host:          "127.0.0.1",
		Port:          port,
		Duration:      time.Second,
		LatencyProbes: 3,
		Binary:        fakeIperf3(t, fakeIperf3Output),
	}, nil)
	if result.Status != StatusFailed {
		t.Fatalf("status = %s", result.Status)
	}
	if !strings.Contains(result.Error, "TCP latency") {
		t.Fatalf("target error is unclear: %q", result.Error)
	}
}

func TestValidateTargetRejectsUnsafeInput(t *testing.T) {
	for _, host := range []string{"", " bad", "-oops", "host/name", "host name"} {
		if err := ValidateTarget(host, 5200); err == nil {
			t.Fatalf("expected invalid host %q", host)
		}
	}
	for _, port := range []int{0, 65536} {
		if err := ValidateTarget("ping.online.net", port); err == nil {
			t.Fatalf("expected invalid port %d", port)
		}
	}
	for _, host := range []string{"ping.online.net", "127.0.0.1", "::1"} {
		if err := ValidateTarget(host, 5200); err != nil {
			t.Fatalf("expected valid host %q: %v", host, err)
		}
	}
}
