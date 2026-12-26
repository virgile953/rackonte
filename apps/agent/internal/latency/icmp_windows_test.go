//go:build windows

package latency

import (
	"context"
	"errors"
	"math"
	"net/netip"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
)

func TestWindowsICMPStructureSizes(t *testing.T) {
	pointerSize := unsafe.Sizeof(uintptr(0))
	optionSize := uintptr(8)
	echoReplySize := uintptr(28)
	v6ReplySize := uintptr(56)
	if pointerSize == 8 {
		optionSize = 16
		echoReplySize = 40
		v6ReplySize = 72
	}
	if got := unsafe.Sizeof(windowsIPOptionInformation{}); got != optionSize {
		t.Fatalf("IP_OPTION_INFORMATION size = %d, want %d", got, optionSize)
	}
	if got := unsafe.Sizeof(windowsICMPEchoReply{}); got != echoReplySize {
		t.Fatalf("ICMP_ECHO_REPLY size = %d, want %d", got, echoReplySize)
	}
	if got := unsafe.Sizeof(windowsICMPv6EchoReply{}); got != v6ReplySize {
		t.Fatalf("ICMPV6_ECHO_REPLY size = %d, want %d", got, v6ReplySize)
	}
	if got := unsafe.Sizeof(windowsSockaddrIn6{}); got != 28 {
		t.Fatalf("sockaddr_in6 size = %d, want 28", got)
	}
}

func TestWindowsICMPProbeInjectedEcho(t *testing.T) {
	var sampled netip.Addr
	var timeouts []time.Duration
	outcome := windowsICMPProbe(context.Background(), "127.0.0.1", func(_ context.Context, addr netip.Addr, timeout time.Duration) (float64, error) {
		sampled = addr
		timeouts = append(timeouts, timeout)
		if len(timeouts) == 2 {
			return 0, errors.New("request timed out (status 11010)")
		}
		return float64(len(timeouts)), nil
	})
	if sampled.String() != "127.0.0.1" {
		t.Fatalf("sampled address = %s", sampled)
	}
	if len(timeouts) != 3 {
		t.Fatalf("attempts = %d", len(timeouts))
	}
	for _, timeout := range timeouts {
		if timeout <= 0 || timeout > icmpAttemptTimeout {
			t.Fatalf("timeout = %s", timeout)
		}
	}
	if len(outcome.Samples) != 2 || outcome.Samples[0] != 1 || outcome.Samples[1] != 3 {
		t.Fatalf("samples = %#v", outcome.Samples)
	}
	if outcome.PacketLossPct == nil || math.Abs(*outcome.PacketLossPct-(100.0/3)) > 0.001 {
		t.Fatalf("loss = %v", outcome.PacketLossPct)
	}
}

func TestWindowsICMPProbeIPv6LiteralAndErrorTruncation(t *testing.T) {
	var sampled netip.Addr
	outcome := windowsICMPProbe(context.Background(), "2001:db8::1", func(_ context.Context, addr netip.Addr, _ time.Duration) (float64, error) {
		sampled = addr
		return 0, errors.New(strings.Repeat("unreachable ", 40))
	})
	if !sampled.Is6() || sampled.String() != "2001:db8::1" {
		t.Fatalf("sampled = %s", sampled)
	}
	if len(outcome.Samples) != 0 || outcome.Error == "" || len(outcome.Error) > maxProbeErrorBytes {
		t.Fatalf("outcome = %+v", outcome)
	}
	if outcome.PacketLossPct == nil || *outcome.PacketLossPct != 100 {
		t.Fatalf("loss = %v", outcome.PacketLossPct)
	}
}

func TestWindowsICMPStatusMapping(t *testing.T) {
	if text := windowsICMPStatusText(11010); text != "request timed out" {
		t.Fatalf("11010 = %q", text)
	}
	if text := windowsICMPStatusText(11003); text != "destination host unreachable" {
		t.Fatalf("11003 = %q", text)
	}
	if text := windowsICMPStatusText(999999); text != "" {
		t.Fatalf("unknown = %q", text)
	}
	if text := windowsICMPStatusDescription(999999); text != "ICMP request failed" {
		t.Fatalf("unknown description = %q", text)
	}
	callText := windowsCallErrorText(syscall.Errno(11010))
	if !strings.Contains(callText, "request timed out") {
		t.Fatalf("call error text = %q", callText)
	}
	if got := windowsTimeoutMillis(0); got != 1 {
		t.Fatalf("min timeout = %d", got)
	}
	if got := windowsTimeoutMillis(time.Hour); got != windowsMaxIPTimeout {
		t.Fatalf("max timeout = %d", got)
	}
}

func TestWindowsNativeICMPLoopback(t *testing.T) {
	prober := &Prober{Now: time.Now}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "127.0.0.1", IntervalSeconds: 60,
	})
	if measurement.Error != nil {
		t.Skipf("native ICMP unavailable in this environment: %s", *measurement.Error)
	}
	if !measurement.Reachable || measurement.SuccessCount != 3 {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 0 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
}
