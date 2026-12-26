// Package shared contains constants and small helpers shared by the Go agent's
// packages. It mirrors packages/shared/src where behavior is common.
package shared

import (
	"crypto/rand"
	"encoding/hex"
	"math"
	"math/big"
	"strings"
	"time"
)

// Default collection intervals in milliseconds.
var DefaultCollectionIntervals = map[string]int{
	"cpu":         5000,
	"memory":      5000,
	"network":     5000,
	"diskio":      5000,
	"filesystem":  30000,
	"docker":      15000,
	"systemd":     30000,
	"temperature": 15000,
	"hardware":    86400000,
	"updates":     21600000,
	"heartbeat":   10000,
	"gpu":         15000,
	"tailscale":   60000,
	"processes":   5000,
}

const (
	IntervalMin     = 2000
	IntervalMax     = 86400000
	HeartbeatMin    = 5000
	HeartbeatMax    = 60000
	SnapshotMin     = 2000
	ReconnectBaseMS = 1000
	ReconnectMaxMS  = 60000
	ReconnectJitter = 0.3
)

// CollectionInterval returns the requested interval clamped to protocol bounds.
func CollectionInterval(intervals map[string]int, key string) int {
	requested, ok := intervals[key]
	if !ok {
		requested = DefaultCollectionIntervals[key]
	}
	if requested == 0 {
		requested = 30000
	}
	if requested < IntervalMin {
		return IntervalMin
	}
	if requested > IntervalMax {
		return IntervalMax
	}
	return requested
}

// HeartbeatInterval returns the heartbeat interval clamped to protocol bounds.
func HeartbeatInterval(intervals map[string]int) time.Duration {
	requested, ok := intervals["heartbeat"]
	if !ok {
		requested = DefaultCollectionIntervals["heartbeat"]
	}
	if requested < HeartbeatMin {
		requested = HeartbeatMin
	}
	if requested > HeartbeatMax {
		requested = HeartbeatMax
	}
	return time.Duration(requested) * time.Millisecond
}

// SnapshotInterval matches the Bun agent: no faster than two seconds, and at
// the faster of CPU and memory collection.
func SnapshotInterval(intervals map[string]int) time.Duration {
	cpu := CollectionInterval(intervals, "cpu")
	memory := CollectionInterval(intervals, "memory")
	value := cpu
	if memory < value {
		value = memory
	}
	if value < SnapshotMin {
		value = SnapshotMin
	}
	return time.Duration(value) * time.Millisecond
}

// BackoffDelay returns capped exponential backoff with symmetric jitter. It
// never returns a negative or zero delay.
func BackoffDelay(attempt int, baseMS, maxMS int, jitter float64) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	if attempt > 20 {
		attempt = 20
	}
	raw := float64(baseMS) * math.Pow(2, float64(attempt))
	if raw > float64(maxMS) {
		raw = float64(maxMS)
	}
	factor := 1 + (randomFloat()*2-1)*jitter
	delay := int(math.Round(raw * factor))
	if delay < 250 {
		delay = 250
	}
	if delay > maxMS {
		delay = maxMS
	}
	return time.Duration(delay) * time.Millisecond
}

func randomFloat() float64 {
	value, err := rand.Int(rand.Reader, big.NewInt(1<<53))
	if err != nil {
		return 0.5
	}
	return float64(value.Int64()) / float64(1<<53)
}

// NewUUID returns a random RFC 4122 version 4 UUID.
func NewUUID() string {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		// crypto/rand should never fail on Linux. A timestamp fallback keeps the
		// agent alive, though it is not cryptographically random.
		now := time.Now().UnixNano()
		for i := range bytes {
			bytes[i] = byte(now >> (i % 8 * 8))
		}
	}
	bytes[6] = (bytes[6] & 0x0f) | 0x40
	bytes[8] = (bytes[8] & 0x3f) | 0x80
	encoded := hex.EncodeToString(bytes[:])
	return encoded[0:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:32]
}

// Interface classification values, matching INTERFACE_CLASSIFICATIONS.
const (
	ClassEthernet  = "ethernet"
	ClassPublicVPS = "public-vps"
	ClassTailscale = "tailscale"
	ClassDocker    = "docker"
	ClassVirtual   = "virtual"
	ClassLoopback  = "loopback"
	ClassWireless  = "wireless"
	ClassBridge    = "bridge"
	ClassTunnel    = "tunnel"
	ClassUnknown   = "unknown"
)

// ClassifyInterface mirrors classifyInterface from packages/shared. The Bun
// agent invokes it without interface hints, so the Go agent does the same.
func ClassifyInterface(name string) string {
	return ClassifyInterfaceWithDescription(name, "")
}

// ClassifyInterfaceWithDescription extends the Linux name-based classifier
// with Windows adapter friendly names and driver descriptions. The existing
// Linux name rules run first and keep their exact behavior; the additional
// hints are matched case-insensitively only when the name did not classify.
func ClassifyInterfaceWithDescription(name, description string) string {
	if name == "lo" {
		return ClassLoopback
	}
	if name == "tailscale0" || strings.HasPrefix(name, "tailscale") || strings.HasPrefix(name, "ts") {
		return ClassTailscale
	}
	if strings.HasPrefix(name, "docker") || strings.HasPrefix(name, "br-") ||
		(strings.HasPrefix(name, "veth") && !strings.HasPrefix(strings.ToLower(name), "vethernet")) {
		return ClassDocker
	}
	if strings.HasPrefix(name, "virbr") || strings.HasPrefix(name, "vmnet") || strings.HasPrefix(name, "lxc") {
		return ClassVirtual
	}
	if strings.HasPrefix(name, "wg") || strings.HasPrefix(name, "tun") || strings.HasPrefix(name, "tap") {
		return ClassTunnel
	}
	if strings.HasPrefix(name, "wl") || strings.HasPrefix(name, "wlan") || strings.HasPrefix(name, "wlp") {
		return ClassWireless
	}
	for _, prefix := range []string{"eth", "enp", "eno", "ens", "enx", "bond", "em"} {
		if strings.HasPrefix(name, prefix) {
			return ClassEthernet
		}
	}
	combined := strings.ToLower(strings.TrimSpace(name + " " + description))
	if combined == "" {
		return ClassUnknown
	}
	nameLower := strings.ToLower(strings.TrimSpace(name))
	containsAny := func(needles ...string) bool {
		for _, needle := range needles {
			if strings.Contains(combined, needle) {
				return true
			}
		}
		return false
	}
	// Windows loopback, Tailscale and Docker aliases take precedence over the
	// generic virtual/tunnel/ethernet hints they are built on.
	if containsAny("loopback") {
		return ClassLoopback
	}
	if containsAny("tailscale") {
		return ClassTailscale
	}
	if containsAny("docker") {
		return ClassDocker
	}
	if containsAny("wireguard", "wintun", "openvpn", "tap-windows", "tap adapter", "anyconnect",
		"globalprotect", "vpn", "l2tp", "ipsec", "ikev2", "pptp", "sstp", "wan miniport",
		"ras async", "teredo", "isatap", "6to4", "tunnel") {
		return ClassTunnel
	}
	// Hyper-V, WSL, VM and Wi-Fi Direct pseudo adapters must not be counted
	// as physical Ethernet or wireless interfaces.
	if containsAny("local area connection*", "hyper-v", "vethernet", "wsl", "vmware", "virtualbox",
		"vbox", "qemu", "virtio", "virtual", "hosted network", "kernel debug", "xen", "parallels",
		"multiplexor") {
		return ClassVirtual
	}
	if containsAny("wi-fi", "wifi", "wireless", "802.11", "wlan") || strings.HasPrefix(nameLower, "wl") {
		return ClassWireless
	}
	if containsAny("ethernet", "gigabit", "gbe", "802.3", "local area connection", "network adapter",
		"rndis", "remote ndis") {
		return ClassEthernet
	}
	return ClassUnknown
}

// TruncateBytes truncates a UTF-8 string without splitting a rune. It is used
// for protocol string limits and follows the byte limits used by the schemas.
func TruncateBytes(value string, max int) string {
	if max <= 0 || len(value) <= max {
		return value
	}
	cut := max
	for cut > 0 && !utf8Start(value[cut]) {
		cut--
	}
	return value[:cut]
}

func utf8Start(b byte) bool { return b&0xc0 != 0x80 }

// Ptr helpers keep collector construction readable.
func Ptr[T any](value T) *T { return &value }

// NilIfEmpty returns nil for an empty string, useful for optional display
// fields that are represented as null in the protocol.
func NilIfEmpty(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}
