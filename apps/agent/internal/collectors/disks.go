package collectors

import (
	"strings"
	"sync"

	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
)

type diskCounters struct {
	readBytes    int64
	writeBytes   int64
	readOps      int64
	writeOps     int64
	ioTimeNs     int64
	timeReliable bool
	at           int64
}

type diskCollector struct {
	mu       sync.Mutex
	previous map[string]diskCounters
}

// diskReading is one platform-independent cumulative counter snapshot for a
// physical disk or device.
type diskReading struct {
	device       string
	readBytes    int64
	writeBytes   int64
	readOps      int64
	writeOps     int64
	ioTimeNs     int64
	timeReliable bool
	model        *string
}

// deriveDiskSamples converts cumulative readings into protocol samples. Rates
// are null until two samples exist for the same device; counter decreases
// (reset, rollover, hot-plug renumbering) start a new baseline instead of
// producing artificial spikes; vanished devices are removed from previous.
func deriveDiskSamples(now int64, readings []diskReading, previous map[string]diskCounters) []protocol.DiskSample {
	samples := make([]protocol.DiskSample, 0, len(readings))
	seen := make(map[string]struct{}, len(readings))
	for _, entry := range readings {
		device := strings.TrimSpace(entry.device)
		if device == "" {
			continue
		}
		if entry.readBytes < 0 || entry.writeBytes < 0 || entry.readOps < 0 ||
			entry.writeOps < 0 || entry.ioTimeNs < 0 {
			continue
		}
		if _, duplicate := seen[device]; duplicate {
			continue
		}
		seen[device] = struct{}{}
		prev, exists := previous[device]
		var readBps, writeBps, utilization, latency *float64
		if exists {
			elapsed := float64(now-prev.at) / 1000
			if elapsed > 0 {
				readDelta := entry.readBytes - prev.readBytes
				writeDelta := entry.writeBytes - prev.writeBytes
				opsDelta := (entry.readOps + entry.writeOps) - (prev.readOps + prev.writeOps)
				ioDelta := entry.ioTimeNs - prev.ioTimeNs
				if readDelta >= 0 {
					readBps = floatPtr(float64(readDelta) / elapsed)
				}
				if writeDelta >= 0 {
					writeBps = floatPtr(float64(writeDelta) / elapsed)
				}
				if entry.timeReliable && prev.timeReliable && ioDelta >= 0 {
					value := (float64(ioDelta) / (elapsed * 1e9)) * 100
					if value < 0 {
						value = 0
					}
					if value > 100 {
						value = 100
					}
					utilization = floatPtr(value)
					if opsDelta > 0 {
						latency = floatPtr(float64(ioDelta) / float64(opsDelta) / 1e6)
					}
				}
			}
		}
		previous[device] = diskCounters{
			readBytes:    entry.readBytes,
			writeBytes:   entry.writeBytes,
			readOps:      entry.readOps,
			writeOps:     entry.writeOps,
			ioTimeNs:     entry.ioTimeNs,
			timeReliable: entry.timeReliable,
			at:           now,
		}
		var model *string
		if entry.model != nil {
			trimmed := strings.TrimSpace(*entry.model)
			if trimmed != "" {
				truncated := shared.TruncateBytes(trimmed, 256)
				model = &truncated
			}
		}
		samples = append(samples, protocol.DiskSample{
			Device:         shared.TruncateBytes(device, 128),
			ReadBytes:      entry.readBytes,
			WriteBytes:     entry.writeBytes,
			ReadOps:        entry.readOps,
			WriteOps:       entry.writeOps,
			ReadBps:        readBps,
			WriteBps:       writeBps,
			UtilizationPct: utilization,
			LatencyMs:      latency,
			Model:          model,
		})
		if len(samples) >= 256 {
			break
		}
	}
	for device := range previous {
		if _, ok := seen[device]; !ok {
			delete(previous, device)
		}
	}
	return samples
}

func floatPtr(value float64) *float64 { return &value }
