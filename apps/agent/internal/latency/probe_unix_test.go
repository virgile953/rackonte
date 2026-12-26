//go:build !windows

package latency

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func fakeUnixPing(t *testing.T, output string) (string, string) {
	t.Helper()
	dir := t.TempDir()
	argsPath := filepath.Join(dir, "args.txt")
	script := filepath.Join(dir, "ping")
	body := "#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$FAKE_PING_ARGS\"\ncat <<'EOF'\n" + output + "\nEOF\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_PING_ARGS", argsPath)
	return script, argsPath
}

func TestUnixICMPUsesLinuxPingArguments(t *testing.T) {
	fixture := `PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.
64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=1.23 ms
64 bytes from 10.0.0.1: icmp_seq=2 ttl=64 time=2.34 ms
64 bytes from 10.0.0.1: icmp_seq=3 ttl=64 time=3.45 ms
--- 10.0.0.1 ping statistics ---
3 packets transmitted, 3 received, 0% packet loss, time 2003ms
`
	ping, argsPath := fakeUnixPing(t, fixture)
	prober := &Prober{
		Now:      time.Now,
		LookPath: func(name string) (string, error) { return ping, nil },
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "10.0.0.1", IntervalSeconds: 60,
	})
	if !measurement.Reachable || measurement.SuccessCount != 3 {
		t.Fatalf("measurement = %+v", measurement)
	}
	args, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(args)); got != "-n -c 3 -W 1 10.0.0.1" {
		t.Fatalf("ping args = %q", got)
	}
}

func TestUnixPingUnavailableUsesLookPath(t *testing.T) {
	prober := &Prober{
		Now: time.Now,
		LookPath: func(string) (string, error) {
			return "", errors.New("missing")
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "127.0.0.1", IntervalSeconds: 60,
	})
	if measurement.Error == nil || *measurement.Error != "unsupported: ping executable is unavailable" {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct != nil {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
}

func TestUnixTailscaleUnavailableUsesLookPath(t *testing.T) {
	prober := &Prober{
		Now: time.Now,
		LookPath: func(string) (string, error) {
			return "", errors.New("missing")
		},
	}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "tailscale", Method: "tailscale",
		Address: "100.64.0.2", IntervalSeconds: 60,
	})
	if measurement.Error == nil || *measurement.Error != "unsupported: tailscale CLI is unavailable" {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct != nil {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
}
