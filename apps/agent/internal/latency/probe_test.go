package latency

import (
	"context"
	"math"
	"net"
	"strconv"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestParseICMPAndTailscaleOutput(t *testing.T) {
	icmp := `PING 10.0.0.1 (10.0.0.1) 56(84) bytes of data.
64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=1.23 ms
64 bytes from 10.0.0.1: icmp_seq=2 ttl=64 time=2.34 ms
64 bytes from 10.0.0.1: icmp_seq=3 ttl=64 time=3.45 ms
--- 10.0.0.1 ping statistics ---
3 packets transmitted, 3 received, 0% packet loss, time 2003ms
rtt min/avg/max/mdev = 1.230/2.340/3.450/0.900 ms
`
	samples := parseICMPTimes(icmp)
	if len(samples) != 3 || samples[0] != 1.23 || samples[2] != 3.45 {
		t.Fatalf("icmp samples = %#v", samples)
	}
	if loss := lossPattern.FindStringSubmatch(icmp); loss == nil || loss[1] != "0" {
		t.Fatalf("loss parse failed: %#v", loss)
	}
	tailscale := `pong from peer (100.64.0.2) via 192.168.1.2:41641 in 2.5 ms
pong from peer (100.64.0.2) via DERP(par) in 24 ms
`
	times := parseTailscaleTimes(tailscale)
	if len(times) != 2 || times[0] != 2.5 || times[1] != 24 {
		t.Fatalf("tailscale samples = %#v", times)
	}
	direct, relayed := tailscalePath(tailscale)
	if !direct || !relayed {
		t.Fatalf("path flags direct=%v relayed=%v", direct, relayed)
	}
}

func TestJitterAndStatistics(t *testing.T) {
	samples := []float64{1, 3, 2}
	jitter := JitterOf(samples)
	if jitter == nil || math.Abs(*jitter-1.5) > 0.001 {
		t.Fatalf("jitter = %v", jitter)
	}
	if JitterOf([]float64{1}) != nil {
		t.Fatal("single sample jitter should be null")
	}
	if minOf(samples) == nil || *minOf(samples) != 1 || maxOf(samples) == nil || *maxOf(samples) != 3 {
		t.Fatal("min/max wrong")
	}
	if averageOf(samples) == nil || math.Abs(*averageOf(samples)-2) > 0.001 {
		t.Fatal("average wrong")
	}
}

func TestTCPProbe(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	stop := make(chan struct{})
	go func() {
		for {
			connection, acceptErr := listener.Accept()
			if acceptErr != nil {
				return
			}
			_ = connection.Close()
			select {
			case <-stop:
				return
			default:
			}
		}
	}()
	defer close(stop)
	address := listener.Addr().(*net.TCPAddr)
	parsedPort := address.Port
	prober := &Prober{Now: time.Now, LookPath: func(string) (string, error) { return "", nil }}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "tcp",
		Address: "127.0.0.1", Port: &parsedPort, IntervalSeconds: 60,
	})
	if !measurement.Reachable || measurement.SuccessCount != 3 || measurement.ProbeCount != 3 {
		t.Fatalf("tcp measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 0 {
		t.Fatalf("packet loss = %+v", measurement.PacketLossPct)
	}
	if measurement.MinRTTMs == nil || measurement.AvgRTTMs == nil || measurement.MaxRTTMs == nil {
		t.Fatalf("RTT statistics missing: %+v", measurement)
	}
	if measurement.Error != nil {
		t.Fatalf("unexpected error: %s", *measurement.Error)
	}
}

func TestTCPProbeUnconfiguredPort(t *testing.T) {
	prober := &Prober{Now: time.Now}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "tcp",
		Address: "127.0.0.1", Port: nil, IntervalSeconds: 60,
	})
	if measurement.Reachable || measurement.Error == nil {
		t.Fatalf("measurement = %+v", measurement)
	}
}

func TestMeasureICMPUnavailableIsExplicit(t *testing.T) {
	prober := &Prober{Now: time.Now, LookPath: func(string) (string, error) {
		return "", strconv.ErrSyntax
	}, ICMP: func(context.Context, string) ICMPOutcome {
		return ICMPOutcome{Unsupported: true, Error: "unsupported: ping executable is unavailable"}
	}}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "127.0.0.1", IntervalSeconds: 60,
	})
	if measurement.Reachable || measurement.Error == nil || measurement.PacketLossPct != nil {
		t.Fatalf("measurement = %+v", measurement)
	}
}
