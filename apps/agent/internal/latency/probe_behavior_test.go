package latency

import (
	"context"
	"errors"
	"math"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestICMPInjectedProviderStatistics(t *testing.T) {
	fixedNow := time.UnixMilli(1_700_000_000_123)
	var observedAddress string
	prober := &Prober{
		Now: func() time.Time { return fixedNow },
		ICMP: func(_ context.Context, address string) ICMPOutcome {
			observedAddress = address
			loss := 0.0
			return ICMPOutcome{
				Samples:       []float64{4, 6, 5},
				PacketLossPct: &loss,
			}
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "192.0.2.10", IntervalSeconds: 60,
	})
	if observedAddress != "192.0.2.10" {
		t.Fatalf("address = %q", observedAddress)
	}
	if !measurement.Reachable || measurement.SuccessCount != 3 || measurement.ProbeCount != 3 {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.ObservedAt != fixedNow.UnixMilli() {
		t.Fatalf("observedAt = %d", measurement.ObservedAt)
	}
	if *measurement.MinRTTMs != 4 || *measurement.AvgRTTMs != 5 || *measurement.MaxRTTMs != 6 {
		t.Fatalf("stats = min %v avg %v max %v", measurement.MinRTTMs, measurement.AvgRTTMs, measurement.MaxRTTMs)
	}
	if measurement.JitterMs == nil || math.Abs(*measurement.JitterMs-1.5) > 0.001 {
		t.Fatalf("jitter = %v", measurement.JitterMs)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 0 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.Error != nil {
		t.Fatalf("unexpected error %q", *measurement.Error)
	}
}

func TestICMPInjectedProviderFailureTruncatesError(t *testing.T) {
	longError := "ICMP probe failed: " + strings.Repeat("x", 400)
	prober := &Prober{
		Now: time.Now,
		ICMP: func(context.Context, string) ICMPOutcome {
			loss := 100.0
			return ICMPOutcome{PacketLossPct: &loss, Error: longError}
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "192.0.2.10", IntervalSeconds: 60,
	})
	if measurement.Reachable || measurement.SuccessCount != 0 {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 100 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.Error == nil {
		t.Fatal("expected explicit error")
	}
	if len(*measurement.Error) > maxProbeErrorBytes {
		t.Fatalf("error too long: %d", len(*measurement.Error))
	}
}

func TestICMPInjectedProviderUnsupportedKeepsNilLoss(t *testing.T) {
	prober := &Prober{
		Now: time.Now,
		ICMP: func(context.Context, string) ICMPOutcome {
			return ICMPOutcome{Unsupported: true, Error: "unsupported: fixture unavailable"}
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "192.0.2.10", IntervalSeconds: 60,
	})
	if measurement.Reachable || measurement.Error == nil || measurement.PacketLossPct != nil {
		t.Fatalf("measurement = %+v", measurement)
	}
	if *measurement.Error != "unsupported: fixture unavailable" {
		t.Fatalf("error = %q", *measurement.Error)
	}
}

func TestICMPProviderReceivesTimeoutAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var deadline time.Duration
	prober := &Prober{
		Now: time.Now,
		ICMP: func(probeCtx context.Context, _ string) ICMPOutcome {
			if probeCtx.Err() != context.Canceled {
				t.Errorf("probe context error = %v", probeCtx.Err())
			}
			if value, ok := probeCtx.Deadline(); ok {
				deadline = time.Until(value)
			}
			loss := 100.0
			return ICMPOutcome{PacketLossPct: &loss, Error: "ICMP probe cancelled"}
		},
	}
	measurement := prober.Measure(ctx, protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "192.0.2.10", IntervalSeconds: 60,
	})
	if measurement.Error == nil || *measurement.Error != "ICMP probe cancelled" {
		t.Fatalf("measurement = %+v", measurement)
	}
	if deadline <= 0 || deadline > 8*time.Second {
		t.Fatalf("probe deadline = %s", deadline)
	}
}

func TestRunICMPAttemptsRetriesAndAggregates(t *testing.T) {
	calls := 0
	outcome := runICMPAttempts(context.Background(), func(_ context.Context, timeout time.Duration) (float64, error) {
		calls++
		if timeout <= 0 || timeout > icmpAttemptTimeout {
			t.Fatalf("attempt timeout = %s", timeout)
		}
		switch calls {
		case 1:
			return 0, errors.New("request timed out")
		case 2:
			return 0, errors.New("request timed out")
		default:
			return 3.5, nil
		}
	})
	if calls != 3 {
		t.Fatalf("calls = %d", calls)
	}
	if len(outcome.Samples) != 1 || outcome.Samples[0] != 3.5 {
		t.Fatalf("samples = %#v", outcome.Samples)
	}
	if outcome.PacketLossPct == nil || math.Abs(*outcome.PacketLossPct-(200.0/3)) > 0.001 {
		t.Fatalf("loss = %v", outcome.PacketLossPct)
	}
	if outcome.Error != "" {
		t.Fatalf("unexpected error %q", outcome.Error)
	}
}

func TestRunICMPAttemptsAllFailTruncatesAndUsesError(t *testing.T) {
	outcome := runICMPAttempts(context.Background(), func(context.Context, time.Duration) (float64, error) {
		return 0, errors.New(strings.Repeat("timeout ", 60))
	})
	if len(outcome.Samples) != 0 {
		t.Fatalf("samples = %#v", outcome.Samples)
	}
	if outcome.PacketLossPct == nil || *outcome.PacketLossPct != 100 {
		t.Fatalf("loss = %v", outcome.PacketLossPct)
	}
	if outcome.Error == "" || len(outcome.Error) > maxProbeErrorBytes {
		t.Fatalf("error len = %d", len(outcome.Error))
	}
}

func TestRunICMPAttemptsRespectsShortDeadlineAndCancellation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	var timeout time.Duration
	outcome := runICMPAttempts(ctx, func(ctx context.Context, attemptTimeout time.Duration) (float64, error) {
		timeout = attemptTimeout
		<-ctx.Done()
		return 0, ctx.Err()
	})
	if timeout <= 0 || timeout > 50*time.Millisecond {
		t.Fatalf("attempt timeout = %s", timeout)
	}
	if len(outcome.Samples) != 0 || *outcome.PacketLossPct != 100 {
		t.Fatalf("outcome = %+v", outcome)
	}
	if !strings.Contains(outcome.Error, "timed out") {
		t.Fatalf("error = %q", outcome.Error)
	}

	cancelCtx, cancelNow := context.WithCancel(context.Background())
	calls := 0
	outcome = runICMPAttempts(cancelCtx, func(context.Context, time.Duration) (float64, error) {
		calls++
		cancelNow()
		return 7, nil
	})
	if calls != 1 || len(outcome.Samples) != 1 || outcome.Samples[0] != 7 {
		t.Fatalf("cancelled outcome = %+v calls=%d", outcome, calls)
	}
	if outcome.PacketLossPct == nil || math.Abs(*outcome.PacketLossPct-(200.0/3)) > 0.001 {
		t.Fatalf("loss = %v", outcome.PacketLossPct)
	}
}

func TestTailscaleInjectedCommandFixture(t *testing.T) {
	fixedNow := time.UnixMilli(1_700_000_000_000)
	trustedPath := "/trusted/tailscale.exe"
	expectedPath := trustedPath
	if absolute, err := filepath.Abs(trustedPath); err == nil {
		expectedPath = absolute
	}
	var gotPath string
	var gotArgs []string
	var gotDeadline time.Duration
	prober := &Prober{
		Now: func() time.Time { return fixedNow },
		LookPath: func(name string) (string, error) {
			if name != "tailscale" {
				t.Fatalf("unexpected lookup %q", name)
			}
			return trustedPath, nil
		},
		RunCommand: func(ctx context.Context, path string, args ...string) ([]byte, error) {
			gotPath = path
			gotArgs = append([]string(nil), args...)
			if deadline, ok := ctx.Deadline(); ok {
				gotDeadline = time.Until(deadline)
			}
			return []byte("pong from peer (100.64.0.2) via 10.0.0.5:41641 in 2.5 ms\r\n" +
				"pong from peer (100.64.0.2) via DERP(par) in 24ms\r\n"), nil
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "tailscale", Method: "tailscale",
		Address: "100.64.0.2", IntervalSeconds: 60,
	})
	if gotPath != expectedPath {
		t.Fatalf("path = %q, want %q", gotPath, expectedPath)
	}
	if strings.Join(gotArgs, " ") != "ping --c 3 100.64.0.2" {
		t.Fatalf("args = %v", gotArgs)
	}
	if gotDeadline <= 0 || gotDeadline > 10*time.Second {
		t.Fatalf("deadline = %s", gotDeadline)
	}
	if !measurement.Reachable || measurement.SuccessCount != 2 || measurement.ObservedAt != fixedNow.UnixMilli() {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.DirectConnection == nil || !*measurement.DirectConnection {
		t.Fatalf("direct = %v", measurement.DirectConnection)
	}
	if measurement.Relayed == nil || !*measurement.Relayed {
		t.Fatalf("relayed = %v", measurement.Relayed)
	}
	if measurement.MinRTTMs == nil || *measurement.MinRTTMs != 2.5 || *measurement.MaxRTTMs != 24 {
		t.Fatalf("rtt = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || math.Abs(*measurement.PacketLossPct-(100.0/3)) > 0.001 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.Error != nil {
		t.Fatalf("unexpected error %q", *measurement.Error)
	}
}

func TestTailscaleInjectedCommandErrorTruncated(t *testing.T) {
	prober := &Prober{
		Now:      time.Now,
		LookPath: func(string) (string, error) { return "tailscale", nil },
		RunCommand: func(context.Context, string, ...string) ([]byte, error) {
			return []byte(strings.Repeat("failed to ping peer ", 40)), errors.New("exit status 1")
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "tailscale", Method: "tailscale",
		Address: "100.64.0.2", IntervalSeconds: 60,
	})
	if measurement.Reachable || measurement.Error == nil || len(*measurement.Error) > maxProbeErrorBytes {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 100 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.DirectConnection != nil || measurement.Relayed != nil {
		t.Fatalf("path should be nil without samples: %+v", measurement)
	}
}

func TestLatencyRejectsOptionInjectionTargets(t *testing.T) {
	called := false
	prober := &Prober{
		Now: time.Now,
		LookPath: func(string) (string, error) {
			called = true
			return "/trusted/tailscale", nil
		},
		ICMP: func(context.Context, string) ICMPOutcome {
			called = true
			return ICMPOutcome{}
		},
		RunCommand: func(context.Context, string, ...string) ([]byte, error) {
			called = true
			return nil, nil
		},
	}
	icmpMeasurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "-f", IntervalSeconds: 60,
	})
	if icmpMeasurement.Error == nil || *icmpMeasurement.Error != "invalid ICMP target address" {
		t.Fatalf("icmp measurement = %+v", icmpMeasurement)
	}
	tailscaleMeasurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "tailscale", Method: "tailscale",
		Address: "--help", IntervalSeconds: 60,
	})
	if tailscaleMeasurement.Error == nil || *tailscaleMeasurement.Error != "invalid Tailscale target address" {
		t.Fatalf("tailscale measurement = %+v", tailscaleMeasurement)
	}
	if called {
		t.Fatal("probe provider must not be called for invalid targets")
	}
}

func TestTCPProbeConnectionRefusedSemantics(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	prober := &Prober{Now: time.Now}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "tcp",
		Address: "127.0.0.1", Port: &port, IntervalSeconds: 60,
	})
	if measurement.Reachable || measurement.SuccessCount != 0 || measurement.ProbeCount != 3 {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 100 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.Error == nil || *measurement.Error != "TCP connection failed" {
		t.Fatalf("error = %v", measurement.Error)
	}
	if measurement.MinRTTMs != nil || measurement.AvgRTTMs != nil || measurement.MaxRTTMs != nil || measurement.JitterMs != nil {
		t.Fatalf("stats must be nil without samples: %+v", measurement)
	}
}

func TestTCPProbePartialLoss(t *testing.T) {
	port := 5201
	attempts := 0
	prober := &Prober{
		Now: time.Now,
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			attempts++
			if attempts == 1 {
				client, server := net.Pipe()
				_ = server.Close()
				return client, nil
			}
			return nil, errors.New("connection refused")
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "tcp",
		Address: "127.0.0.1", Port: &port, IntervalSeconds: 60,
	})
	if !measurement.Reachable || measurement.SuccessCount != 1 {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || math.Abs(*measurement.PacketLossPct-(200.0/3)) > 0.001 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.Error != nil {
		t.Fatalf("unexpected error %q", *measurement.Error)
	}
	if measurement.JitterMs != nil {
		t.Fatalf("single sample jitter should be nil: %v", measurement.JitterMs)
	}
}

func TestExecutableDiscoveryHelpers(t *testing.T) {
	previousVerify := verifyDiscoveredExecutable
	t.Cleanup(func() { verifyDiscoveredExecutable = previousVerify })
	verifyDiscoveredExecutable = func(string) error { return nil }

	base := t.TempDir()
	trusted := filepath.Join(base, "dir with space", "ipërf")
	if err := os.MkdirAll(trusted, 0o755); err != nil {
		t.Fatal(err)
	}
	executablePath := filepath.Join(trusted, "iperf3.exe")
	if err := os.WriteFile(executablePath, []byte("fake"), 0o755); err != nil {
		t.Fatal(err)
	}
	directoryNamedExe := filepath.Join(base, "dir named exe")
	if err := os.MkdirAll(filepath.Join(directoryNamedExe, "iperf3.exe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if found := findExecutableInTrustedDirs([]string{"relative", ".", directoryNamedExe, trusted}, []string{"iperf3.exe"}); found != executablePath {
		t.Fatalf("found = %q, want %q", found, executablePath)
	}
	if found := findExecutableInTrustedDirs([]string{"relative", directoryNamedExe}, []string{"iperf3.exe"}); found != "" {
		t.Fatalf("unexpected relative or directory match: %q", found)
	}
	pathEnv := strings.Join([]string{"", ".", "relative/bin", `"` + trusted + `"`, trusted}, string(os.PathListSeparator))
	dirs := executableSearchDirs(pathEnv, string(os.PathListSeparator))
	if len(dirs) != 1 || dirs[0] != trusted {
		t.Fatalf("dirs = %#v", dirs)
	}

	verifyDiscoveredExecutable = func(string) error { return errors.New("untrusted executable ACL") }
	if found := findExecutableInTrustedDirs([]string{trusted}, []string{"iperf3.exe"}); found != "" {
		t.Fatalf("untrusted executable must be skipped: %q", found)
	}
}

func TestICMPOutcomeFromPingOutputPreservesSemantics(t *testing.T) {
	fixture := `PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.
64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=1.23 ms
64 bytes from 10.0.0.1: icmp_seq=2 ttl=64 time=2.34 ms
--- 10.0.0.1 ping statistics ---
3 packets transmitted, 2 received, 33.3333% packet loss, time 2003ms
`
	outcome := icmpOutcomeFromPingOutput(fixture)
	if len(outcome.Samples) != 2 || outcome.Error != "" {
		t.Fatalf("outcome = %+v", outcome)
	}
	if outcome.PacketLossPct == nil || math.Abs(*outcome.PacketLossPct-33.3333) > 0.0001 {
		t.Fatalf("loss = %v", outcome.PacketLossPct)
	}
	failed := icmpOutcomeFromPingOutput("")
	if len(failed.Samples) != 0 || failed.Error != "ICMP probe failed" || *failed.PacketLossPct != 100 {
		t.Fatalf("failed outcome = %+v", failed)
	}
}
