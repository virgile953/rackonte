//go:build windows

package latency

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	windowsAFInet6      = 23
	windowsMaxIPTimeout = 60_000
)

var (
	iphlpapiDLL         = windows.NewLazySystemDLL("iphlpapi.dll")
	procIcmpCreateFile  = iphlpapiDLL.NewProc("IcmpCreateFile")
	procIcmpCloseHandle = iphlpapiDLL.NewProc("IcmpCloseHandle")
	procIcmpSendEcho    = iphlpapiDLL.NewProc("IcmpSendEcho")
	procIcmp6CreateFile = iphlpapiDLL.NewProc("Icmp6CreateFile")
	procIcmp6SendEcho2  = iphlpapiDLL.NewProc("Icmp6SendEcho2")
)

type windowsIPOptionInformation struct {
	TTL         uint8
	TOS         uint8
	Flags       uint8
	OptionsSize uint8
	OptionsData uintptr
}

type windowsICMPEchoReply struct {
	Address       uint32
	Status        uint32
	RoundTripTime uint32
	DataSize      uint16
	Reserved      uint16
	Data          uintptr
	Options       windowsIPOptionInformation
}

// windowsIPv6AddressEx mirrors the packed Windows SDK IPV6_ADDRESS_EX layout:
// sin6_port (2), sin6_flowinfo (4), sin6_addr (16), sin6_scope_id (4). The
// header wraps the structure in pack(1), so it is 26 bytes without a family
// field. Go cannot express the unaligned fields directly, so keep the packed
// bytes and expose the layout through constants/tests instead.
type windowsIPv6AddressEx [26]byte

const (
	windowsIPv6AddressExSize          = 26
	windowsICMPv6ReplyStatusOffset    = 28
	windowsICMPv6ReplyRTTMillisecs    = 32
	windowsICMPv6EchoReplyStructBytes = 36
)

// windowsICMPv6EchoReply mirrors ICMPV6_ECHO_REPLY / ICMPV6_ECHO_REPLY_LH:
// Address (26 bytes) + alignment padding (2 bytes) + Status (4) + RTT (4).
// Reply payload bytes follow the fixed 36-byte structure in the buffer.
type windowsICMPv6EchoReply struct {
	Address       windowsIPv6AddressEx
	Status        uint32
	RoundTripTime uint32
}

type windowsICMPEchoReplyBuffer struct {
	Reply   windowsICMPEchoReply
	Payload [64]byte
}

type windowsICMPv6EchoReplyBuffer struct {
	Reply   windowsICMPv6EchoReply
	Payload [64]byte
}

func init() {
	if unsafe.Sizeof(windowsIPv6AddressEx{}) != windowsIPv6AddressExSize ||
		unsafe.Offsetof(windowsICMPv6EchoReply{}.Status) != windowsICMPv6ReplyStatusOffset ||
		unsafe.Offsetof(windowsICMPv6EchoReply{}.RoundTripTime) != windowsICMPv6ReplyRTTMillisecs ||
		unsafe.Sizeof(windowsICMPv6EchoReply{}) != windowsICMPv6EchoReplyStructBytes {
		panic("latency: ICMPv6 echo reply layout does not match Windows SDK")
	}
}

type windowsSockaddrIn6 struct {
	Family   uint16
	Port     uint16
	FlowInfo uint32
	Addr     [16]byte
	ScopeID  uint32
}

// windowsICMPProbe resolves address and runs three echo attempts through the
// injected echo function. Tests exercise the aggregation with fake providers.
func windowsICMPProbe(
	ctx context.Context,
	address string,
	echo func(context.Context, netip.Addr, time.Duration) (float64, error),
) ICMPOutcome {
	addr, err := resolveWindowsICMPAddress(ctx, address)
	if err != nil {
		loss := 100.0
		return ICMPOutcome{
			PacketLossPct: &loss,
			Error:         truncateProbeError("ICMP probe failed: " + err.Error()),
		}
	}
	return runICMPAttempts(ctx, func(attemptCtx context.Context, timeout time.Duration) (float64, error) {
		return echo(attemptCtx, addr, timeout)
	})
}

func (prober *Prober) platformICMPProbe(ctx context.Context, address string) ICMPOutcome {
	return windowsICMPProbe(ctx, address, defaultWindowsEcho)
}

func resolveWindowsICMPAddress(ctx context.Context, address string) (netip.Addr, error) {
	address = strings.TrimSpace(address)
	if address == "" {
		return netip.Addr{}, errors.New("empty ICMP address")
	}
	if addr, err := netip.ParseAddr(address); err == nil {
		return addr.Unmap(), nil
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, address)
	if err != nil {
		return netip.Addr{}, err
	}
	var ipv6 netip.Addr
	for _, resolved := range addresses {
		addr, ok := netip.AddrFromSlice(resolved.IP)
		if !ok {
			continue
		}
		addr = addr.Unmap()
		if resolved.Zone != "" && addr.Is6() {
			addr = addr.WithZone(resolved.Zone)
		}
		if addr.Is4() {
			return addr, nil
		}
		if !ipv6.IsValid() {
			ipv6 = addr
		}
	}
	if ipv6.IsValid() {
		return ipv6, nil
	}
	return netip.Addr{}, fmt.Errorf("no IP address found for %s", address)
}

func defaultWindowsEcho(_ context.Context, addr netip.Addr, timeout time.Duration) (float64, error) {
	if addr.Is4() {
		return windowsEchoIPv4(addr, timeout)
	}
	if addr.Is6() {
		return windowsEchoIPv6(addr, timeout)
	}
	return 0, errors.New("unsupported ICMP address family")
}

func windowsEchoIPv4(addr netip.Addr, timeout time.Duration) (float64, error) {
	handleRaw, _, callErr := procIcmpCreateFile.Call()
	if !validWindowsICMPHandle(handleRaw) {
		return 0, fmt.Errorf("IcmpCreateFile failed: %s", windowsCallErrorText(callErr))
	}
	defer func() { _, _, _ = procIcmpCloseHandle.Call(handleRaw) }()

	ipv4 := addr.As4()
	destination := binary.LittleEndian.Uint32(ipv4[:])
	var request [32]byte
	for index := range request {
		request[index] = byte(index)
	}
	var buffer windowsICMPEchoReplyBuffer
	replyCount, _, sendErr := procIcmpSendEcho.Call(
		handleRaw,
		uintptr(destination),
		uintptr(unsafe.Pointer(&request[0])),
		uintptr(len(request)),
		0,
		uintptr(unsafe.Pointer(&buffer)),
		uintptr(unsafe.Sizeof(buffer)),
		uintptr(windowsTimeoutMillis(timeout)),
	)
	if replyCount == 0 {
		return 0, fmt.Errorf("IcmpSendEcho failed: %s", windowsCallErrorText(sendErr))
	}
	if status := buffer.Reply.Status; status != 0 {
		return 0, fmt.Errorf("%s (status %d)", windowsICMPStatusDescription(status), status)
	}
	return float64(buffer.Reply.RoundTripTime), nil
}

func windowsEchoIPv6(addr netip.Addr, timeout time.Duration) (float64, error) {
	handleRaw, _, callErr := procIcmp6CreateFile.Call()
	if !validWindowsICMPHandle(handleRaw) {
		return 0, fmt.Errorf("Icmp6CreateFile failed: %s", windowsCallErrorText(callErr))
	}
	defer func() { _, _, _ = procIcmpCloseHandle.Call(handleRaw) }()

	var source windowsSockaddrIn6
	source.Family = windowsAFInet6
	var destination windowsSockaddrIn6
	destination.Family = windowsAFInet6
	destination.Addr = addr.As16()
	destination.ScopeID = windowsIPv6ScopeID(addr.Zone())

	var request [32]byte
	for index := range request {
		request[index] = byte(index)
	}
	var buffer windowsICMPv6EchoReplyBuffer
	replyCount, _, sendErr := procIcmp6SendEcho2.Call(
		handleRaw,
		0,
		0,
		0,
		uintptr(unsafe.Pointer(&source)),
		uintptr(unsafe.Pointer(&destination)),
		uintptr(unsafe.Pointer(&request[0])),
		uintptr(len(request)),
		0,
		uintptr(unsafe.Pointer(&buffer)),
		uintptr(unsafe.Sizeof(buffer)),
		uintptr(windowsTimeoutMillis(timeout)),
	)
	if replyCount == 0 {
		return 0, fmt.Errorf("Icmp6SendEcho2 failed: %s", windowsCallErrorText(sendErr))
	}
	if status := buffer.Reply.Status; status != 0 {
		return 0, fmt.Errorf("%s (status %d)", windowsICMPStatusDescription(status), status)
	}
	return float64(buffer.Reply.RoundTripTime), nil
}

func validWindowsICMPHandle(handle uintptr) bool {
	return handle != 0 && handle != ^uintptr(0)
}

func windowsTimeoutMillis(timeout time.Duration) uint32 {
	millis := timeout / time.Millisecond
	if millis < 1 {
		millis = 1
	}
	if millis > windowsMaxIPTimeout {
		millis = windowsMaxIPTimeout
	}
	return uint32(millis)
}

func windowsIPv6ScopeID(zone string) uint32 {
	if zone == "" {
		return 0
	}
	if value, err := strconv.ParseUint(zone, 10, 32); err == nil {
		return uint32(value)
	}
	if iface, err := net.InterfaceByName(zone); err == nil && iface.Index > 0 {
		return uint32(iface.Index)
	}
	return 0
}

func windowsCallErrorText(err error) string {
	if err == nil {
		return "unknown error"
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if errno == 0 {
			return "unknown error"
		}
		code := uint32(errno)
		if text := windowsICMPStatusText(code); text != "" {
			return fmt.Sprintf("%s (error %d)", text, code)
		}
		return fmt.Sprintf("%v", errno)
	}
	return err.Error()
}

func windowsICMPStatusDescription(status uint32) string {
	if text := windowsICMPStatusText(status); text != "" {
		return text
	}
	return "ICMP request failed"
}

// windowsICMPStatusText maps the IP_STATUS codes returned by the Windows IP
// Helper API to stable English diagnostics. No localized command output is parsed.
func windowsICMPStatusText(status uint32) string {
	switch status {
	case 0:
		return "success"
	case 5:
		return "access denied"
	case 87:
		return "invalid parameter"
	case 1460:
		return "request timed out"
	case 11001:
		return "reply buffer too small"
	case 11002:
		return "destination network unreachable"
	case 11003:
		return "destination host unreachable"
	case 11004:
		return "destination protocol unreachable"
	case 11005:
		return "destination port unreachable"
	case 11006:
		return "no resources available"
	case 11007:
		return "bad option"
	case 11008:
		return "hardware error"
	case 11009:
		return "packet too big"
	case 11010:
		return "request timed out"
	case 11011:
		return "bad request"
	case 11012:
		return "bad route"
	case 11013:
		return "TTL expired in transit"
	case 11014:
		return "TTL expired during reassembly"
	case 11015:
		return "parameter problem"
	case 11016:
		return "source quench"
	case 11017:
		return "option too big"
	case 11018:
		return "bad destination"
	case 11050:
		return "general failure"
	default:
		return ""
	}
}
