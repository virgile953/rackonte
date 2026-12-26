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
	if pointerSize == 8 {
		optionSize = 16
		echoReplySize = 40
	}
	if got := unsafe.Sizeof(windowsIPOptionInformation{}); got != optionSize {
		t.Fatalf("IP_OPTION_INFORMATION size = %d, want %d", got, optionSize)
	}
	if got := unsafe.Sizeof(windowsICMPEchoReply{}); got != echoReplySize {
		t.Fatalf("ICMP_ECHO_REPLY size = %d, want %d", got, echoReplySize)
	}
	if got := unsafe.Offsetof(windowsICMPEchoReply{}.Status); got != 4 {
		t.Fatalf("ICMP_ECHO_REPLY.Status offset = %d, want 4", got)
	}
	if got := unsafe.Offsetof(windowsICMPEchoReply{}.RoundTripTime); got != 8 {
		t.Fatalf("ICMP_ECHO_REPLY.RoundTripTime offset = %d, want 8", got)
	}
	if got := unsafe.Offsetof(windowsICMPEchoReply{}.Data); got != 16 {
		t.Fatalf("ICMP_ECHO_REPLY.Data offset = %d, want 16", got)
	}
	optionsOffset := uintptr(20)
	if pointerSize == 8 {
		optionsOffset = 24
	}
	if got := unsafe.Offsetof(windowsICMPEchoReply{}.Options); got != optionsOffset {
		t.Fatalf("ICMP_ECHO_REPLY.Options offset = %d, want %d", got, optionsOffset)
	}
	if got := unsafe.Sizeof(windowsIPv6AddressEx{}); got != windowsIPv6AddressExSize {
		t.Fatalf("IPV6_ADDRESS_EX size = %d, want %d", got, windowsIPv6AddressExSize)
	}
	if got := unsafe.Offsetof(windowsICMPv6EchoReply{}.Address); got != 0 {
		t.Fatalf("ICMPV6_ECHO_REPLY.Address offset = %d, want 0", got)
	}
	if got := unsafe.Offsetof(windowsICMPv6EchoReply{}.Status); got != windowsICMPv6ReplyStatusOffset {
		t.Fatalf("ICMPV6_ECHO_REPLY.Status offset = %d, want %d", got, windowsICMPv6ReplyStatusOffset)
	}
	if got := unsafe.Offsetof(windowsICMPv6EchoReply{}.RoundTripTime); got != windowsICMPv6ReplyRTTMillisecs {
		t.Fatalf("ICMPV6_ECHO_REPLY.RoundTripTime offset = %d, want %d", got, windowsICMPv6ReplyRTTMillisecs)
	}
	if got := unsafe.Sizeof(windowsICMPv6EchoReply{}); got != windowsICMPv6EchoReplyStructBytes {
		t.Fatalf("ICMPV6_ECHO_REPLY size = %d, want %d", got, windowsICMPv6EchoReplyStructBytes)
	}
	if got := unsafe.Sizeof(windowsSockaddrIn6{}); got != 28 {
		t.Fatalf("sockaddr_in6 size = %d, want 28", got)
	}
	// Both reply buffers must hold the fixed reply struct plus the 32-byte
	// request payload echoed by IcmpSendEcho/Icmp6SendEcho2.
	if got := unsafe.Sizeof(windowsICMPEchoReplyBuffer{}); got < unsafe.Sizeof(windowsICMPEchoReply{})+32 {
		t.Fatalf("ICMPv4 reply buffer too small: %d", got)
	}
	if got := unsafe.Sizeof(windowsICMPv6EchoReplyBuffer{}); got < windowsICMPv6EchoReplyStructBytes+32 {
		t.Fatalf("ICMPv6 reply buffer too small: %d", got)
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

func TestWindowsNativeICMPv6Loopback(t *testing.T) {
	prober := &Prober{Now: time.Now}
	measurement := prober.Measure(context.Background(), protocol.LatencyPlanTarget{
		TargetMachineID: "machine-123", Transport: "lan", Method: "icmp",
		Address: "::1", IntervalSeconds: 60,
	})
	if measurement.Error != nil {
		if windowsICMPv6UnavailableText(*measurement.Error) {
			t.Skipf("native IPv6 ICMP unavailable in this environment: %s", *measurement.Error)
		}
		t.Fatalf("native IPv6 ICMP loopback failed: %s", *measurement.Error)
	}
	if !measurement.Reachable || measurement.SuccessCount != 3 || measurement.ProbeCount != 3 {
		t.Fatalf("measurement = %+v", measurement)
	}
	if measurement.PacketLossPct == nil || *measurement.PacketLossPct != 0 {
		t.Fatalf("loss = %v", measurement.PacketLossPct)
	}
	if measurement.MinRTTMs == nil || measurement.AvgRTTMs == nil || measurement.MaxRTTMs == nil {
		t.Fatalf("missing RTT statistics: %+v", measurement)
	}
}

func windowsICMPv6UnavailableText(reason string) bool {
	lower := strings.ToLower(reason)
	for _, marker := range []string{
		"icmp6createfile failed",
		"not supported",
		"not implemented",
		"protocol not supported",
		"destination host unreachable",
		"destination net unreachable",
		"destination protocol unreachable",
		"request timed out",
		"no resources available",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func TestWindowsICMPv6UnavailableClassification(t *testing.T) {
	if !windowsICMPv6UnavailableText("Icmp6CreateFile failed: unknown error") {
		t.Fatal("missing ICMPv6 API must be classified unavailable")
	}
	if !windowsICMPv6UnavailableText("request timed out (error 11010)") {
		t.Fatal("IPv6 loopback timeout must be classified unavailable")
	}
	if windowsICMPv6UnavailableText("invalid parameter (status 87)") {
		t.Fatal("invalid parameter must fail the test, not skip it")
	}
}
