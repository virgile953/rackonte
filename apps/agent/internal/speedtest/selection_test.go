package speedtest

import (
	"context"
	"fmt"
	"net"
	"testing"
	"time"
)

const successIperf3Output = `printf '[  5]   0.00-0.50   sec  6.25 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
printf '[  5]   0.00-1.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
`

const busyIperf3Error = "iperf3: error - the server is busy running a test. try again later"

func busyOnPorts(ports []int) string {
	script := ""
	for _, port := range ports {
		script += fmt.Sprintf(
			"case \" $* \" in *\" -p %d \"*) echo %q >&2; exit 1;; esac\n",
			port,
			busyIperf3Error,
		)
	}
	return script + successIperf3Output
}

func alwaysBusy() string {
	return fmt.Sprintf("echo %q >&2\nexit 1\n", busyIperf3Error)
}

func selectionOptions(binary string, candidates ...Candidate) ExternalOptions {
	return ExternalOptions{
		Binary:                binary,
		Candidates:            candidates,
		Transport:             TransportTCP,
		Direction:             DirectionBoth,
		DownloadDuration:      time.Second,
		UploadDuration:        time.Second,
		Streams:               1,
		ReportingInterval:     time.Second,
		IPVersion:             "auto",
		ConnectionTimeout:     500 * time.Millisecond,
		LatencyProbes:         3,
		PortStrategy:          "sequential",
		Retry:                 RetryPolicy{OnBusy: true, OnRefused: true, OnTimeout: true, MaxPortAttempts: 3, MinDelayMs: 1, MaxDelayMs: 2},
		ServerFallbackEnabled: true,
		MaxServers:            3,
		SelectionDeadline:     5 * time.Second,
		AllowPrivateTargets:   true,
	}
}

func candidate(id string, ports ...int) Candidate {
	return Candidate{
		ServerID:   id,
		Name:       id,
		Host:       "127.0.0.1",
		Transport:  TransportTCP,
		Ports:      ports,
		Directions: []string{"download", "upload"},
	}
}

func TestRunExternalRetriesBusyPortAndReusesPortForUpload(t *testing.T) {
	busyPort := tcpTestPort(t)
	successPort := tcpTestPort(t)
	options := selectionOptions(
		fakeIperf3(t, busyOnPorts([]int{busyPort})),
		candidate("one", busyPort, successPort),
	)
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s / %s)", result.Status, result.ErrorCode, result.Error)
	}
	if result.DownloadPort != successPort || result.UploadPort != successPort {
		t.Fatalf("ports = %d/%d, want %d", result.DownloadPort, result.UploadPort, successPort)
	}
	if result.DownloadMbps == nil || *result.DownloadMbps != 105 {
		t.Fatalf("download = %v", result.DownloadMbps)
	}
	if len(result.Attempts) < 2 {
		t.Fatalf("attempts = %+v", result.Attempts)
	}
	if result.Attempts[0].Code != CodeServerBusy || result.Attempts[0].Connected {
		t.Fatalf("first attempt = %+v", result.Attempts[0])
	}
	last := result.Attempts[len(result.Attempts)-1]
	if !last.Connected || last.Port != successPort {
		t.Fatalf("last attempt = %+v", last)
	}
}

func TestRunExternalRetriesConnectionRefused(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	refused := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	successPort := tcpTestPort(t)
	result := RunExternal(
		context.Background(),
		selectionOptions(fakeIperf3(t, successIperf3Output), candidate("one", refused, successPort)),
		nil,
	)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s / %s)", result.Status, result.ErrorCode, result.Error)
	}
	if result.DownloadPort != successPort {
		t.Fatalf("download port = %d", result.DownloadPort)
	}
	if len(result.Attempts) < 2 || result.Attempts[0].Code != CodeConnectionRefused {
		t.Fatalf("attempts = %+v", result.Attempts)
	}
}

func TestRunExternalFailsAfterPortsExhausted(t *testing.T) {
	port := tcpTestPort(t)
	options := selectionOptions(fakeIperf3(t, alwaysBusy()), candidate("one", port))
	options.Retry.MaxPortAttempts = 2
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusFailed {
		t.Fatalf("status = %s", result.Status)
	}
	if result.ErrorCode != CodeServerBusy {
		t.Fatalf("error code = %s (%s)", result.ErrorCode, result.Error)
	}
	if result.DownloadPort != 0 {
		t.Fatalf("download port = %d", result.DownloadPort)
	}
}

func TestRunExternalFallsBackToAnotherServer(t *testing.T) {
	firstPort := tcpTestPort(t)
	secondPort := tcpTestPort(t)
	options := selectionOptions(
		fakeIperf3(t, busyOnPorts([]int{firstPort})),
		candidate("first", firstPort),
		candidate("second", secondPort),
	)
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s / %s)", result.Status, result.ErrorCode, result.Error)
	}
	if result.ServerID != "second" || result.DownloadPort != secondPort {
		t.Fatalf("selected = %s:%d", result.ServerID, result.DownloadPort)
	}
	if len(result.ServerFallbacks) != 1 {
		t.Fatalf("fallbacks = %+v", result.ServerFallbacks)
	}
	if result.ServerFallbacks[0].FromServerID != "first" ||
		result.ServerFallbacks[0].ToServerID != "second" {
		t.Fatalf("fallback = %+v", result.ServerFallbacks[0])
	}
}

func TestRunExternalPreservesDownloadWhenUploadFails(t *testing.T) {
	port := tcpTestPort(t)
	script := `case " $* " in
  *" -R "*) ` + successIperf3Output + `;;
  *) echo "iperf3: error - the server is busy running a test. try again later" >&2; exit 1;;
esac
`
	options := selectionOptions(fakeIperf3(t, script), candidate("one", port))
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusFailed {
		t.Fatalf("status = %s", result.Status)
	}
	if result.DownloadMbps == nil || *result.DownloadMbps != 105 {
		t.Fatalf("download = %v", result.DownloadMbps)
	}
	if result.UploadMbps != nil {
		t.Fatalf("upload = %v", result.UploadMbps)
	}
	if result.DownloadPort != port || result.UploadPort != 0 {
		t.Fatalf("ports = %d/%d", result.DownloadPort, result.UploadPort)
	}
	if result.ErrorCode != CodeServerBusy {
		t.Fatalf("error = %s", result.ErrorCode)
	}
}

func TestRunExternalCancelsDuringRetryDelay(t *testing.T) {
	first := tcpTestPort(t)
	second := tcpTestPort(t)
	options := selectionOptions(fakeIperf3(t, alwaysBusy()), candidate("one", first, second))
	options.Retry.MinDelayMs = 5000
	options.Retry.MaxDelayMs = 5000
	ctx, cancel := context.WithCancelCause(context.Background())
	go func() {
		time.Sleep(150 * time.Millisecond)
		cancel(ErrCanceled)
	}()
	started := time.Now()
	result := RunExternal(ctx, options, nil)
	if result.Status != StatusCanceled {
		t.Fatalf("status = %s (%s)", result.Status, result.ErrorCode)
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("cancellation took %s", elapsed)
	}
}

func TestRunExternalEnforcesPrivateTargetPolicy(t *testing.T) {
	port := tcpTestPort(t)
	options := selectionOptions(fakeIperf3(t, successIperf3Output), candidate("one", port))
	options.AllowPrivateTargets = false
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusFailed || result.ErrorCode != CodeInvalidConfiguration {
		t.Fatalf("result = %s / %s", result.Status, result.ErrorCode)
	}
}

func TestRunExternalEnforcesTrafficCap(t *testing.T) {
	port := tcpTestPort(t)
	script := `printf '[  5]   0.00-0.50   sec  100 MBytes  1600 Mbits/sec    0   1.00 MBytes\n'
printf '[  5]   0.00-1.00   sec  200 MBytes  1600 Mbits/sec    0   1.00 MBytes\n'
`
	options := selectionOptions(fakeIperf3(t, script), candidate("one", port))
	options.Direction = DirectionDownload
	options.MaxTestBytes = 1 << 20
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusFailed || result.ErrorCode != CodeTrafficLimitReached {
		t.Fatalf("result = %s / %s (%s)", result.Status, result.ErrorCode, result.Error)
	}
}

func TestRunExternalRejectsMissingInterface(t *testing.T) {
	port := tcpTestPort(t)
	options := selectionOptions(fakeIperf3(t, successIperf3Output), candidate("one", port))
	options.InterfaceName = "definitely-not-an-interface"
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusFailed || result.ErrorCode != CodeInvalidConfiguration {
		t.Fatalf("result = %s / %s", result.Status, result.ErrorCode)
	}
}

func TestOrderPortsStrategies(t *testing.T) {
	ports := []int{5200, 5201, 5202, 5203}
	if got := orderPorts(Candidate{Ports: ports}, "sequential", 0); len(got) != 4 || got[0] != 5200 {
		t.Fatalf("sequential = %v", got)
	}
	a := orderPorts(Candidate{Ports: ports}, "round-robin", 5202)
	b := orderPorts(Candidate{Ports: ports}, "round-robin", 5202)
	if len(a) != 4 || a[0] != 5202 || a[1] != 5203 || a[2] != 5200 || a[3] != 5201 {
		t.Fatalf("round robin = %v", a)
	}
	if a[0] != b[0] || a[3] != b[3] {
		t.Fatalf("round robin is not deterministic: %v %v", a, b)
	}
	last := orderPorts(Candidate{Ports: ports}, "last-successful-first", 5202)
	if last[0] != 5202 || len(last) != 4 {
		t.Fatalf("last successful = %v", last)
	}
	randomized := orderPorts(Candidate{Ports: ports}, "randomized", 0)
	if len(randomized) != 4 {
		t.Fatalf("randomized = %v", randomized)
	}
	seen := make(map[int]bool)
	for _, port := range randomized {
		seen[port] = true
	}
	for _, port := range ports {
		if !seen[port] {
			t.Fatalf("randomized missing port %d: %v", port, randomized)
		}
	}
}

func TestNormalizePortListCompacts(t *testing.T) {
	if got := NormalizePortList([]int{5202, 5200, 5201, 5215, 5200}); got != "5200-5202,5215" {
		t.Fatalf("normalized = %q", got)
	}
}

func TestRunExternalMeasuredTransferOutlivesSelectionDeadline(t *testing.T) {
	port := tcpTestPort(t)
	script := `sleep 0.4
` + successIperf3Output
	options := selectionOptions(fakeIperf3(t, script), candidate("one", port))
	options.Direction = DirectionDownload
	options.SelectionDeadline = 150 * time.Millisecond
	result := RunExternal(context.Background(), options, nil)
	if result.Status != StatusComplete {
		t.Fatalf("status = %s (%s / %s)", result.Status, result.ErrorCode, result.Error)
	}
	if result.DownloadMbps == nil || *result.DownloadMbps != 105 {
		t.Fatalf("download = %v", result.DownloadMbps)
	}
}
