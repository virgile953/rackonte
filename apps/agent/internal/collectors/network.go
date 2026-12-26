package collectors

import (
	"fmt"
	"math"
	"strings"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

// Windows IF_TYPE values from ipifcons.h, kept portable for classification
// tests. They are only consulted when name/description hints are inconclusive.
const (
	adapterIfTypeEthernetCsmacd   = 6
	adapterIfTypePPP              = 23
	adapterIfTypeSoftwareLoopback = 24
	adapterIfTypeIEEE80211        = 71
	adapterIfTypeTunnel           = 131
)

type networkCounters struct {
	rxBytes int64
	txBytes int64
	at      int64
}

type networkCollector struct {
	mu       sync.Mutex
	previous map[string]networkCounters
}

// networkReading is one platform-independent interface counter snapshot.
// ID is the stable interface identity used for rate baselines and the wire
// interface name; Name/Description are hints for classification.
type networkReading struct {
	ID          string
	Name        string
	Description string
	IfType      uint32

	RxBytes   int64
	TxBytes   int64
	RxPackets int64
	TxPackets int64
	RxErrors  int64
	TxErrors  int64
	RxDropped int64
	TxDropped int64

	LinkUp    *bool
	SpeedMbps *float64
	Addresses []string
	MTU       uint32
	MAC       string
}

func networkInterfaceID(entry networkReading) string {
	if id := strings.TrimSpace(entry.ID); id != "" {
		return id
	}
	if name := strings.TrimSpace(entry.Name); name != "" {
		return name
	}
	return strings.TrimSpace(entry.Description)
}

// ClassifyAdapterInterface extends the shared name/description classifier
// with the Windows interface type when hints are inconclusive (for localized
// adapter names). Linux callers pass no ifType and keep name-only behavior.
func ClassifyAdapterInterface(name, description string, ifType uint32) string {
	classification := shared.ClassifyInterfaceWithDescription(name, description)
	if classification != shared.ClassUnknown {
		return classification
	}
	switch ifType {
	case adapterIfTypeSoftwareLoopback:
		return shared.ClassLoopback
	case adapterIfTypeIEEE80211:
		return shared.ClassWireless
	case adapterIfTypeTunnel, adapterIfTypePPP:
		return shared.ClassTunnel
	case adapterIfTypeEthernetCsmacd:
		return shared.ClassEthernet
	default:
		return shared.ClassUnknown
	}
}

// linkSpeedMbps converts Windows ReceiveLinkSpeed/TransmitLinkSpeed (bits per
// second) to Mbps, preferring receive speed and returning nil when unknown.
func linkSpeedMbps(receiveBitsPerSecond, transmitBitsPerSecond uint64) *float64 {
	bits := receiveBitsPerSecond
	if bits == 0 {
		bits = transmitBitsPerSecond
	}
	if bits == 0 {
		return nil
	}
	mbps := float64(bits) / 1_000_000
	if mbps <= 0 || math.IsNaN(mbps) || math.IsInf(mbps, 0) || mbps > 1_000_000 {
		return nil
	}
	return &mbps
}

// formatInterfaceGUID renders a stable Windows adapter GUID (with braces) and
// returns "" for the nil GUID so callers can fall back to a friendly name.
func formatInterfaceGUID(data1 uint32, data2, data3 uint16, data4 [8]byte) string {
	if data1 == 0 && data2 == 0 && data3 == 0 && data4 == [8]byte{} {
		return ""
	}
	return fmt.Sprintf("{%08x-%04x-%04x-%02x%02x-%02x%02x%02x%02x%02x%02x}",
		data1, data2, data3,
		data4[0], data4[1], data4[2], data4[3],
		data4[4], data4[5], data4[6], data4[7])
}

func normalizeInterfaceAddresses(addresses []string) []string {
	result := make([]string, 0, len(addresses))
	seen := make(map[string]struct{}, len(addresses))
	for _, address := range addresses {
		trimmed := strings.TrimSpace(address)
		if trimmed == "" {
			continue
		}
		trimmed = shared.TruncateBytes(trimmed, 128)
		if _, duplicate := seen[trimmed]; duplicate {
			continue
		}
		seen[trimmed] = struct{}{}
		result = append(result, trimmed)
		if len(result) >= 64 {
			break
		}
	}
	return result
}

// buildNetworkSamples converts interface readings into protocol samples,
// preserving provider order (Linux /proc/net/dev order; Windows provider sorts
// deterministically). Rates are nil on first sight, on counter decreases
// (reset/rollover) and when elapsed time is non-positive. Vanished interfaces
// are removed from previous so a hot-plugged interface starts a new baseline.
func buildNetworkSamples(now int64, readings []networkReading, previous map[string]networkCounters) []protocol.NetworkInterfaceSample {
	samples := make([]protocol.NetworkInterfaceSample, 0, len(readings))
	seen := make(map[string]struct{}, len(readings))
	for _, entry := range readings {
		id := shared.TruncateBytes(networkInterfaceID(entry), 64)
		if id == "" {
			continue
		}
		if entry.RxBytes < 0 || entry.TxBytes < 0 || entry.RxPackets < 0 || entry.TxPackets < 0 ||
			entry.RxErrors < 0 || entry.TxErrors < 0 || entry.RxDropped < 0 || entry.TxDropped < 0 {
			continue
		}
		if _, duplicate := seen[id]; duplicate {
			continue
		}
		seen[id] = struct{}{}
		prev, exists := previous[id]
		var rxBps, txBps *float64
		if exists {
			elapsed := float64(now-prev.at) / 1000
			if elapsed > 0 {
				rxDelta := entry.RxBytes - prev.rxBytes
				txDelta := entry.TxBytes - prev.txBytes
				if rxDelta >= 0 {
					rxBps = floatPtr(float64(rxDelta) / elapsed)
				}
				if txDelta >= 0 {
					txBps = floatPtr(float64(txDelta) / elapsed)
				}
			}
		}
		previous[id] = networkCounters{rxBytes: entry.RxBytes, txBytes: entry.TxBytes, at: now}
		var linkUp *bool
		if entry.LinkUp != nil {
			value := *entry.LinkUp
			linkUp = &value
		}
		var speed *float64
		if entry.SpeedMbps != nil && *entry.SpeedMbps > 0 && !math.IsNaN(*entry.SpeedMbps) && !math.IsInf(*entry.SpeedMbps, 0) {
			value := *entry.SpeedMbps
			speed = &value
		}
		name := strings.TrimSpace(entry.Name)
		if name == "" {
			name = id
		}
		classification := ClassifyAdapterInterface(name, entry.Description, entry.IfType)
		sample := protocol.NetworkInterfaceSample{
			Interface:      id,
			RxBytes:        entry.RxBytes,
			TxBytes:        entry.TxBytes,
			RxPackets:      entry.RxPackets,
			TxPackets:      entry.TxPackets,
			RxErrors:       entry.RxErrors,
			TxErrors:       entry.TxErrors,
			RxDropped:      entry.RxDropped,
			TxDropped:      entry.TxDropped,
			RxBps:          rxBps,
			TxBps:          txBps,
			LinkUp:         linkUp,
			SpeedMbps:      speed,
			Addresses:      normalizeInterfaceAddresses(entry.Addresses),
			Classification: classification,
		}
		if name != "" && name != id {
			sample.Name = shared.Ptr(shared.TruncateBytes(name, 256))
		}
		if description := strings.TrimSpace(entry.Description); description != "" {
			sample.Description = shared.Ptr(shared.TruncateBytes(description, 512))
		}
		if mac := strings.TrimSpace(entry.MAC); mac != "" {
			sample.MAC = shared.Ptr(shared.TruncateBytes(mac, 64))
		}
		if entry.MTU > 0 && entry.MTU <= 1_048_576 {
			mtu := int(entry.MTU)
			sample.MTU = &mtu
		}
		samples = append(samples, sample)
		if len(samples) >= 256 {
			break
		}
	}
	for id := range previous {
		if _, ok := seen[id]; !ok {
			delete(previous, id)
		}
	}
	return samples
}

func saturatingSumUint64ToInt64(values ...uint64) int64 {
	var sum uint64
	for _, value := range values {
		if value > math.MaxUint64-sum {
			return math.MaxInt64
		}
		sum += value
	}
	return filesystemClampUint64ToInt64(sum)
}

func boolPtr(value bool) *bool { return &value }
